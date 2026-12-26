import { expect, test } from "bun:test";
import { bodyStream } from "../../client/confidential/transport";

// What the client does with an answer before its caller reads it: `body` is
// looked at, then the response is cloned for the accounting. Bun before 1.4
// empties a string, bytes or Blob body there.
for (const body of ["text ".repeat(1000), new TextEncoder().encode("bytes"), ""]) {
  test(`an answer the transport built survives the client's clones (${typeof body}, ${body.length})`, async () => {
    const response = new Response(bodyStream(body), { status: 200 });
    void response.body;
    const first = response.clone();
    const second = response.clone();
    const text = typeof body === "string" ? body : new TextDecoder().decode(body);
    expect(await first.text()).toBe(text);
    expect(await response.text()).toBe(text);
    expect(await second.text()).toBe(text);
  });
}
