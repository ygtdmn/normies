type Subscribe = (listener: (event: unknown) => void) => () => void;

/** Streams stay open for as long as the page does, so they are counted, not rate limited. */
export const MAX_STREAMS = 200;
export const MAX_STREAMS_PER_CLIENT = 5;

/** How to close each open stream, and the client it belongs to. */
const activeStreams = new Map<() => void, string>();

export function closeListingStreams() {
    for (const close of [...activeStreams.keys()]) close();
}

/** Who has no room for another stream: this client, the server, or neither. */
export function streamsFull(client: string): "client" | "server" | null {
    let open = 0;
    for (const owner of activeStreams.values()) if (owner === client) open++;
    if (open >= MAX_STREAMS_PER_CLIENT) return "client";
    return activeStreams.size >= MAX_STREAMS ? "server" : null;
}

export function listingEventStream(signal: AbortSignal, subscribe: Subscribe, client = "") {
    let cleanup: () => void;
    return new ReadableStream<Uint8Array>({
        start(controller) {
            const encoder = new TextEncoder();
            let closed = false;
            const send = (message: string) => {
                if (closed) return;
                // Reconnect slow clients instead of holding an unbounded event queue.
                if ((controller.desiredSize ?? 0) <= 0) close();
                else controller.enqueue(encoder.encode(message));
            };
            // One refresh sends all its events in one go, before any client can read. They leave as one
            // chunk, so the queue only fills up when a client is really behind.
            let batch = "";
            const unsubscribe = subscribe((event) => {
                if (!batch) {
                    queueMicrotask(() => {
                        const message = batch;
                        batch = "";
                        send(message);
                    });
                }
                batch += "data: " + JSON.stringify(event) + "\n\n";
            });
            const heartbeat = setInterval(() => send(": heartbeat\n\n"), 15_000).unref();
            cleanup = () => {
                if (closed) return;
                closed = true;
                clearInterval(heartbeat);
                unsubscribe();
                activeStreams.delete(close);
                signal.removeEventListener("abort", close);
            };
            function close() {
                if (closed) return;
                cleanup();
                controller.close();
            }
            activeStreams.set(close, client);
            signal.addEventListener("abort", close, { once: true });
            if (signal.aborted) close();
            else send(":ok\n\n");
        },
        cancel() {
            cleanup();
        },
    }, { highWaterMark: 64 });
}
