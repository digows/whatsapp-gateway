// The media bucket, in memory: what either gateway version writes, the other reads. Counts the writes of each key.
import { createServer } from "node:http";
const objects = new Map(), writes = {};
createServer(async (request, response) =>
{
  const key = decodeURIComponent(request.url.split("?")[0]);
  if (key === "/writes")
  {
    response.end(JSON.stringify(writes));
    return;
  }
  if (request.method === "PUT")
  {
    if (request.headers["content-encoding"]?.includes("aws-chunked"))
    {
      response.writeHead(501).end();
      return;
    }
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const metadata = Object.fromEntries(
      Object.entries(request.headers).filter(([name]) =>
        name === "content-type" || name.startsWith("x-amz-meta-")
      ),
    );
    objects.set(key, { body: Buffer.concat(chunks), metadata });
    writes[key] = (writes[key] ?? 0) + 1;
    response.writeHead(200, { etag: "\"fixture\"" }).end();
    return;
  }
  const found = request.method === "GET" ? objects.get(key) : undefined;
  if (!found)
  {
    response.writeHead(404, { "content-type": "application/xml" }).end(
      "<Error><Code>NoSuchKey</Code></Error>",
    );
    return;
  }
  response.writeHead(200, { ...found.metadata, "content-length": found.body.length }).end(found.body);
}).listen(9000, "0.0.0.0");
