import { strict as assert } from "node:assert";
import * as http from "node:http";
import { AddressInfo } from "node:net";
import { format } from "node:util";
import axios from "axios";
import { describeRequestError } from "../../language-service/src/home-assistant/haConnection";

// A failed REST request was logged whole. An AxiosError carries the request config, so the
// log showed the Authorization header and the token in it. callApi and callService now log
// describeRequestError(error) instead.
suite("Request error logging", () => {
  const token = "secret-token-that-must-not-be-logged";

  async function withServer<T>(status: number, run: (url: string) => Promise<T>): Promise<T> {
    const server = http.createServer((_request, response) => {
      response.writeHead(status, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ message: "Nope" }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      return await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  }

  // The error of a request made as callApi makes it
  async function requestError(url: string): Promise<unknown> {
    try {
      await axios.request({
        method: "get",
        url: `${url}/api/config`,
        headers: { Authorization: `Bearer ${token}` },
      });
    } catch (error) {
      return error;
    }
    assert.fail("The request succeeded");
  }

  test("an answer with an error status is described without the token", async () => {
    const error = await withServer(401, requestError);
    // Logged whole, as before, it shows the token
    assert.ok(format(error).includes(token));

    const description = describeRequestError(error);
    assert.match(description, /HTTP 401/);
    assert.ok(!description.includes(token), description);
  });

  test("a request that gets no answer is described without the token", async () => {
    // Nothing listens on the port of a server that was closed
    const url = await withServer(200, async (address) => address);
    const description = describeRequestError(await requestError(url));
    assert.match(description, /ECONNREFUSED/);
    assert.ok(!description.includes(token), description);
  });

  test("other errors are described by their message", () => {
    assert.match(describeRequestError(new Error("boom")), /^Error: boom/);
    assert.equal(describeRequestError("text"), "text");
  });
});
