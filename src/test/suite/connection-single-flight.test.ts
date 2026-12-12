import { strict as assert } from "node:assert";
import { HaConnection } from "../../language-service/src/home-assistant/haConnection";

// At startup the client sends two configuration changes a few milliseconds apart. Each one
// reconnected, so two WebSockets were opened and the first was never closed.

suite("Home Assistant connection, one at a time", () => {
  interface FakeConnection {
    id: number;
    closed: boolean;
    close: () => void;
    addEventListener: () => void;
    sendMessagePromise: () => Promise<unknown[]>;
  }

  // An HaConnection whose WebSockets are fake: each open waits until the test settles it with
  // succeed or fail, and the opens in flight and the connections made are recorded
  function haConnection() {
    const configuration = {
      isConfigured: true,
      token: "token",
      url: "https://homeassistant.local:8123",
      ignoreCertificates: false,
      useSystemCertificates: false,
      devMockConnection: false,
    };
    const connection = new HaConnection(configuration as any, { apply: (): void => undefined });
    const pending: {
      succeed: () => void;
      fail: (error: unknown) => void;
      signal: AbortSignal;
    }[] = [];
    const opened: FakeConnection[] = [];
    const state = { inFlight: 0, maxInFlight: 0 };
    (connection as any).openConnection = (_auth: unknown, signal: AbortSignal): Promise<FakeConnection> =>
      new Promise((resolve, reject) => {
        state.inFlight++;
        state.maxInFlight = Math.max(state.maxInFlight, state.inFlight);
        pending.push({
          signal,
          succeed: () => {
            state.inFlight--;
            const fake: FakeConnection = {
              id: opened.length + 1,
              closed: false,
              close: () => {
                fake.closed = true;
              },
              addEventListener: (): void => undefined,
              // Every registry lookup is answered with an empty list
              sendMessagePromise: async (): Promise<unknown[]> => [],
            };
            opened.push(fake);
            resolve(fake);
          },
          fail: (error) => {
            state.inFlight--;
            reject(error);
          },
        });
      });
    const live = (): FakeConnection | undefined => (connection as any).connection;
    const open = (): FakeConnection[] => opened.filter((c) => !c.closed);
    return { configuration, connection, pending, opened, state, live, open };
  }

  // Lets the awaits in HaConnection run
  const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

  test("two overlapping configuration updates open one connection", async () => {
    const c = haConnection();

    const first = c.connection.notifyConfigUpdate();
    const second = c.connection.notifyConfigUpdate();
    await settle();
    assert.equal(c.pending.length, 1);
    assert.equal(c.state.inFlight, 1);

    c.pending[0].succeed();
    await settle();
    // The second update runs after the first, sees the connection with the current settings,
    // and keeps it
    assert.equal(c.pending.length, 1);
    await Promise.all([first, second]);

    assert.equal(c.state.maxInFlight, 1);
    assert.equal(c.opened.length, 1);
    assert.deepEqual(c.open(), [c.live()]);
  });

  test("the last settings win when they change between overlapping updates", async () => {
    const c = haConnection();

    const first = c.connection.notifyConfigUpdate();
    await settle();
    c.configuration.url = "https://other.local:8123";
    const second = c.connection.notifyConfigUpdate();
    // A third, like the second, shares its run
    const third = c.connection.notifyConfigUpdate();
    assert.equal(third, second);
    await settle();
    // The second waits for the first to finish
    assert.equal(c.pending.length, 1);

    c.pending[0].succeed();
    await settle();
    assert.equal(c.pending.length, 2);
    assert.equal(c.state.maxInFlight, 1);
    c.pending[1].succeed();
    await Promise.all([first, second]);

    // The first connection, for the old URL, was closed, and one is open
    assert.equal(c.opened[0].closed, true);
    assert.deepEqual(c.open(), [c.live()]);
    assert.equal(c.live()?.id, 2);
    assert.equal((c.connection as any).lastSuccessfulConfig.url, "https://other.local:8123");
  });

  test("callers that connect at the same time share one attempt", async () => {
    const c = haConnection();

    const attempts = [c.connection.tryConnect(), c.connection.tryConnect(), c.connection.tryConnect()];
    await settle();
    assert.equal(c.pending.length, 1);
    c.pending[0].succeed();
    await Promise.all(attempts);

    assert.equal(c.opened.length, 1);
    assert.deepEqual(c.open(), [c.live()]);
  });

  test("closes a connection superseded while it connected", async () => {
    const c = haConnection();

    // Connecting at startup with the old settings when they change
    const startup = c.connection.tryConnect();
    await settle();
    c.configuration.token = "new-token";
    const update = c.connection.notifyConfigUpdate();
    await settle();
    // The update doesn't wait for the attempt for the old settings
    assert.equal(c.pending.length, 2);

    c.pending[1].succeed();
    await settle();
    c.pending[0].succeed();
    await Promise.all([startup, update]);

    assert.equal(c.opened.length, 2);
    // Opened last, for the old settings: closed
    assert.equal(c.opened[1].closed, true);
    assert.deepEqual(c.open(), [c.live()]);
    assert.equal((c.connection as any).lastSuccessfulConfig.token, "new-token");
  });

  test("a superseded attempt that fails doesn't drop the current connection", async () => {
    const c = haConnection();
    let failures = 0;
    c.connection.onConnectionFailed = (): void => {
      failures++;
    };

    const startup = c.connection.tryConnect();
    await settle();
    c.configuration.token = "new-token";
    const update = c.connection.notifyConfigUpdate();
    await settle();
    c.pending[1].succeed();
    await settle();
    c.pending[0].fail(new Error("connection refused"));
    await Promise.all([startup, update]);

    assert.equal(failures, 0);
    assert.deepEqual(c.open(), [c.live()]);
    assert.equal(c.live()?.id, 1);
  });

  test("gives up on an attempt that never finishes, so the next update can connect", async () => {
    const c = haConnection();
    (c.connection as any).connectTimeoutMs = 20;

    // A server that accepts the WebSocket but never finishes authenticating
    const first = c.connection.notifyConfigUpdate();
    await settle();
    c.configuration.url = "https://other.local:8123";
    const second = c.connection.notifyConfigUpdate();

    // The first update gives up after the time limit, so the second runs
    await first;
    assert.equal(c.pending[0].signal.aborted, true);
    await settle();
    assert.equal(c.pending.length, 2);
    c.pending[1].succeed();
    await second;
    assert.equal((c.connection as any).lastSuccessfulConfig.url, "https://other.local:8123");

    // The abandoned attempt connects after all: that connection is closed, not used
    c.pending[0].succeed();
    await settle();
    assert.equal(c.opened.length, 2);
    assert.equal(c.opened[1].closed, true);
    assert.deepEqual(c.open(), [c.live()]);
  });

  test("a lookup waiting for a superseded attempt waits for its replacement", async () => {
    const c = haConnection();

    const startup = c.connection.tryConnect();
    await settle();
    // An area lookup waits for the startup attempt
    const areas = (c.connection as any).getHassAreas();
    await settle();
    c.configuration.token = "new-token";
    const update = c.connection.notifyConfigUpdate();
    await settle();

    // The startup attempt, now superseded, fails before its replacement connects
    c.pending[0].fail(new Error("connection refused"));
    await settle();
    c.pending[1].succeed();
    await Promise.all([startup, update]);

    // The lookup followed the replacement, instead of keeping a failed result in the cache
    assert.deepEqual(await areas, {});
    assert.deepEqual(await (c.connection as any).hassAreas, {});
  });
});
