import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "./server.js";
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

test("MCP reports empty results without repeating paid requests and keeps successful batch files", async (t) => {
	const directory = await mkdtemp(join(tmpdir(), "image-mcp-"));
	const env = { WIKIVIBE_OUTPUT_DIR: directory, WIKIVIBE_CONFIG_DIR: directory, WIKIVIBE_API_KEY: "test" };
	for (const [key, value] of Object.entries(env)) {
		const previous = process.env[key];
		process.env[key] = value;
		t.after(() => {
			if (previous === undefined) delete process.env[key];
			else process.env[key] = previous;
		});
	}
	t.after(() => rm(directory, { recursive: true, force: true }));
	const source = join(directory, "source.png");
	await writeFile(source, Buffer.of(1));
	const good = { data: [{ b64_json: "AQ==" }] };
	const empty = { data: [] };
	const replies = [empty, empty, good, empty, good, good, good, good, empty, good, empty];
	let calls = 0;
	t.mock.method(globalThis, "fetch", async (_url: unknown, init?: RequestInit) => {
		assert.equal(init?.method, "POST");
		return Response.json(replies[calls++]);
	});
	const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
	const server = createServer();
	const client = new Client({ name: "test", version: "1" });
	t.after(async () => { await client.close(); await server.close(); });
	await server.connect(serverSide);
	await client.connect(clientSide);
	const single = await client.callTool({ name: "generate_image", arguments: { prompt } });
	assert.equal(calls, 1);
	assert.equal(single.isError, true);
	assert.match(JSON.stringify(single.content), /no image.*history/i);
	const edit = await client.callTool({ name: "edit_image", arguments: { prompt, images: [source] } });
	assert.equal(calls, 2);
	assert.equal(edit.isError, true);
	assert.match(JSON.stringify(edit.content), /no image.*history/i);
	const saved = join(directory, "first.png");
	const mixed = await client.callTool({
		name: "generate_image", arguments: { prompts: ["first", "missing", "last"], output_path: saved },
	});
	assert.equal(calls, 5);
	assert.ok(!mixed.isError);
	assert.match(JSON.stringify(mixed.content), /Generated 2 of 3.*FAILED.*missing.*no image/i);
	assert.deepEqual(await readFile(saved), Buffer.of(1));
	const full = await client.callTool({ name: "generate_image", arguments: { prompts: ["one", "two"] } });
	assert.equal(calls, 7);
	assert.ok(!full.isError);
	assert.match(JSON.stringify(full.content), /Generated 2 of 2/);
	assert.doesNotMatch(JSON.stringify(full.content), /FAILED/);

	for (const name of ["generate_image", "edit_image"]) {
		const path = join(directory, name + ".png");
		const before: number = calls;
		const partial = await client.callTool({
			name, arguments: { prompt, n: 3, output_path: path, ...(name === "edit_image" ? { images: [source] } : {}) },
		});
		assert.equal(calls, before + 2);
		assert.ok(!partial.isError);
		assert.match(JSON.stringify(partial.content), /FAILED.*2.*3.*history/i);
		assert.ok(JSON.stringify(partial.content).includes(path));
		assert.ok(JSON.stringify(partial.content).includes('"type":"image"'));
		assert.deepEqual(await readFile(path), Buffer.of(1));
	}
});
