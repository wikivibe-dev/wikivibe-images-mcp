import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { getJson, WikiVibeError } from "./api.js";
import { editImage, generateImage } from "./images.js";

const credentials = { baseUrl: "https://example.invalid", apiKey: "test" };
const prompt = "test";

test("paid image requests and safe reads have separate retry policies", async (t) => {
	const directory = await mkdtemp(join(tmpdir(), "image-test-"));
	const previous = process.env.WIKIVIBE_OUTPUT_DIR;
	process.env.WIKIVIBE_OUTPUT_DIR = directory;
	t.after(async () => {
		if (previous === undefined) delete process.env.WIKIVIBE_OUTPUT_DIR;
		else process.env.WIKIVIBE_OUTPUT_DIR = previous;
		await rm(directory, { recursive: true, force: true });
	});
	t.mock.method(globalThis, "setTimeout", (resolve: () => void) => queueMicrotask(resolve));
	let calls = 0;
	let respond: () => Response;
	t.mock.method(globalThis, "fetch", async () => {
		calls += 1;
		return respond();
	});

	for (const send of [
		(n = 1) => generateImage(credentials, { prompt, n }),
		(n = 1) => editImage(credentials, { prompt, n, images: [{ base64: "AQ==" }] }),
	]) {
		for (const failure of [
			() => { throw new Error("response lost"); },
			() => new Response(null, { status: 504 }),
			() => new Response("{"),
		]) {
			calls = 0;
			respond = failure;
			await assert.rejects(() => send(), (error) => {
				assert.equal(calls, 1);
				assert.ok(error instanceof WikiVibeError && !error.retryable);
				assert.match(error.message, /unknown.*history/i);
				return true;
			});
		}
		calls = 0;
		respond = () => new Response("denied", { status: 403 });
		await assert.rejects(() => send(), { status: 403, message: "denied" });
		assert.equal(calls, 1);
		calls = 0;
		respond = () => Response.json({ data: [{ b64_json: "AQ==" }] });
		assert.equal((await send(2)).images.length, 2);
		assert.equal(calls, 2);
	}
	calls = 0;
	respond = () => calls === 1 ? new Response(null, { status: 504 }) : Response.json({ data: [] });
	assert.deepEqual(await getJson(credentials, "/models"), { data: [] });
	assert.equal(calls, 2);
});
