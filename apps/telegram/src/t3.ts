// oxlint-disable effecttsgo/global-fetch -- Standalone Node process.
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import {
  type ModelSelection,
  ORCHESTRATION_PROTOCOL_QUERY_PARAM,
  ORCHESTRATION_PROTOCOL_VERSION,
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationProjectShell,
  type OrchestrationV2Command,
  type OrchestrationV2ThreadLaunchInput,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2ThreadStreamItem,
  RpcScopeAuthorization,
  type ThreadId,
  WS_METHODS,
  WsRpcGroup,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as Schema from "effect/Schema";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Socket from "effect/socket/Socket";

const makeClient = RpcClient.make(WsRpcGroup.middleware(RpcScopeAuthorization));
type Client = Effect.Success<typeof makeClient>;

class T3Client extends Context.Service<T3Client, Client>()("@t3tools/telegram/t3/T3Client") {}

class ShellMissingError extends Schema.TaggedError<ShellMissingError>()("ShellMissingError", {}) {
  override get message(): string {
    return "T3 Code sent no project list.";
  }
}

const REQUEST_TIMEOUT = Duration.seconds(60);
const LOST_SOCKET_RETRIES = 5;
const RETRY_DELAY = Duration.seconds(2);

export interface Shell {
  readonly projects: ReadonlyArray<OrchestrationProjectShell>;
  readonly threads: ReadonlyArray<OrchestrationV2ThreadShell>;
}

const isLostSocket = (error: unknown) =>
  typeof error === "object" && error !== null && "_tag" in error && error._tag === "RpcClientError";

const retryLostSocket = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  retriesLeft = LOST_SOCKET_RETRIES,
): Effect.Effect<A, E, R> =>
  effect.pipe(
    Effect.catchIf(
      (error) => retriesLeft > 0 && isLostSocket(error),
      () =>
        Effect.sleep(RETRY_DELAY).pipe(
          Effect.andThen(Effect.suspend(() => retryLostSocket(effect, retriesLeft - 1))),
        ),
    ),
  );

export class T3 {
  readonly #runtime: ManagedRuntime.ManagedRuntime<T3Client, never>;
  readonly #url: string;
  readonly #token: string;

  constructor(url: string, token: string) {
    this.#url = url;
    this.#token = token;
    const socketUrl = new URL("/ws", url);
    socketUrl.protocol = socketUrl.protocol === "https:" ? "wss:" : "ws:";
    socketUrl.searchParams.set(
      ORCHESTRATION_PROTOCOL_QUERY_PARAM,
      String(ORCHESTRATION_PROTOCOL_VERSION),
    );
    this.#runtime = ManagedRuntime.make(
      Layer.effect(T3Client, makeClient).pipe(
        Layer.provide(RpcClient.layerProtocolSocket({ pingTimeout: Duration.seconds(15) })),
        Layer.provide(
          Socket.layerWebSocket(socketUrl.toString(), {
            openTimeout: Duration.seconds(15),
            headers: { authorization: `Bearer ${token}` },
          }),
        ),
        Layer.provide(NodeSocket.layerWebSocketConstructor),
        Layer.provide(RpcSerialization.layerJson),
      ),
    );
  }

  async verify(): Promise<void> {
    let response: Response;
    try {
      response = await fetch(new URL("/api/auth/websocket-ticket", this.#url), {
        method: "POST",
        headers: { authorization: `Bearer ${this.#token}` },
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new Error(`No T3 Code server answered at ${this.#url}.`);
    }
    await response.body?.cancel();
    if (response.status === 401 || response.status === 403) {
      throw new Error("The T3 Code server rejected the saved token. Run setup again to pair.");
    }
    if (!response.ok) throw new Error(`The T3 Code server answered ${response.status}.`);
    const descriptor = await fetch(new URL("/.well-known/t3/environment", this.#url), {
      signal: AbortSignal.timeout(15_000),
    });
    const { orchestrationProtocolVersion: version = 1 } = (await descriptor.json()) as {
      readonly orchestrationProtocolVersion?: number;
    };
    if (version !== ORCHESTRATION_PROTOCOL_VERSION) {
      throw new Error(
        `The T3 Code server speaks protocol ${version}, but this bot needs ${ORCHESTRATION_PROTOCOL_VERSION}. Update the older one.`,
      );
    }
  }

  #request<A, E>(use: (client: Client) => Effect.Effect<A, E>): Promise<A> {
    return this.#runtime.runPromise(
      Effect.gen(function* () {
        const client = yield* T3Client;
        return yield* retryLostSocket(use(client)).pipe(Effect.timeout(REQUEST_TIMEOUT));
      }),
    );
  }

  dispatch(command: OrchestrationV2Command) {
    return this.#request((client) => client[ORCHESTRATION_V2_WS_METHODS.dispatchCommand](command));
  }

  launch(input: OrchestrationV2ThreadLaunchInput) {
    return this.#request((client) => client[ORCHESTRATION_V2_WS_METHODS.launchThread](input));
  }

  shell(): Promise<Shell> {
    return this.#request((client) =>
      client[ORCHESTRATION_V2_WS_METHODS.subscribeShell]({}).pipe(
        Stream.filter((item) => item.kind === "snapshot"),
        Stream.runHead,
        Effect.flatMap(
          Option.match({
            onNone: () => Effect.fail(new ShellMissingError()),
            onSome: (item) => Effect.succeed(item.snapshot),
          }),
        ),
      ),
    );
  }

  async defaultModel(): Promise<ModelSelection | null> {
    const config = await this.#request((client) => client[WS_METHODS.serverGetConfig]({}));
    if (config.settings.defaultModelSelection !== null) {
      return config.settings.defaultModelSelection;
    }
    for (const provider of config.providers) {
      if (
        !provider.enabled ||
        !provider.installed ||
        provider.status !== "ready" ||
        provider.auth.status === "unauthenticated"
      ) {
        continue;
      }
      const model = provider.models.find((entry) => entry.isDefault) ?? provider.models[0];
      if (model !== undefined) return { instanceId: provider.instanceId, model: model.slug };
    }
    return null;
  }

  watchThread(
    threadId: ThreadId,
    onItem: (item: OrchestrationV2ThreadStreamItem) => void,
    onError: (error: unknown) => void,
  ): () => void {
    const controller = new AbortController();
    this.#runtime.runFork(
      Effect.gen(function* () {
        const client = yield* T3Client;
        return yield* client[ORCHESTRATION_V2_WS_METHODS.subscribeThread]({ threadId }).pipe(
          Stream.runForEach((item) => Effect.sync(() => onItem(item))),
          Effect.catch((error) => Effect.sync(() => onError(error))),
          Effect.andThen(Effect.sleep(RETRY_DELAY)),
          Effect.forever,
        );
      }),
      { signal: controller.signal },
    );
    return () => controller.abort();
  }

  close(): Promise<void> {
    return this.#runtime.dispose();
  }
}
