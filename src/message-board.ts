import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { db, hasRole, users } from "./database.js";
import { readUpload, UploadError, type Attachment } from "./board-attachments.js";
import { checkNewUsername } from "./account-rename.js";

db.exec(`
  CREATE TABLE IF NOT EXISTS board_posts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    author TEXT REFERENCES users(username) ON UPDATE CASCADE ON DELETE SET NULL,
    named INTEGER NOT NULL DEFAULT 0,
    message TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'Unreviewed',
    note TEXT NOT NULL DEFAULT '',
    reviewer TEXT REFERENCES users(username) ON UPDATE CASCADE ON DELETE SET NULL,
    reviewed_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS board_by_author ON board_posts(author, created_at);
  CREATE INDEX IF NOT EXISTS board_by_status ON board_posts(status, id);
  CREATE TABLE IF NOT EXISTS board_attachments (
    post_id INTEGER NOT NULL REFERENCES board_posts(id) ON DELETE CASCADE,
    slot INTEGER NOT NULL,
    extension TEXT NOT NULL,
    image INTEGER NOT NULL,
    data BLOB NOT NULL,
    PRIMARY KEY (post_id, slot)
  );
`);
if (!db.prepare("SELECT 1 FROM pragma_table_info('board_posts') WHERE name = 'alias'").get()) {
  db.exec("ALTER TABLE board_posts ADD COLUMN alias TEXT REFERENCES board_aliases(name)");
}

const statuses = ["Unreviewed", "Confirmed", "Unsupported", "Questioning", "Denied"];
const pageSize = 30;
// Keep private author and reviewer details out of the feed, even when an admin is browsing.
const feedFields = `id, message, created_at, status, note,
  CASE WHEN named THEN author ELSE alias END AS name, coalesce(author = @viewer, 0) AS mine`;
const feed = db.prepare(`SELECT ${feedFields} FROM board_posts WHERE id < @before ORDER BY id DESC LIMIT ${pageSize + 1}`);
const filtered = db.prepare(`SELECT ${feedFields} FROM board_posts WHERE status = @status AND id < @before ORDER BY id DESC LIMIT ${pageSize + 1}`);
const recent = db.prepare("SELECT count(*) FROM board_posts WHERE author = ? AND created_at > ?").pluck();
const myAlias = db.prepare("SELECT name FROM board_aliases WHERE username = ?").pluck();
const claim = db.prepare("INSERT INTO board_aliases (username, name) VALUES (?, ?)");
const insert = db.prepare("INSERT INTO board_posts (author, named, alias, message, created_at) VALUES (?, ?, ?, ?, ?)");
const files = db.prepare("SELECT slot, extension, image, length(data) AS size FROM board_attachments WHERE post_id = ? ORDER BY slot");
const file = db.prepare("SELECT extension, image, data FROM board_attachments WHERE post_id = ? AND slot = ?");
const attach = db.prepare("INSERT INTO board_attachments (post_id, slot, extension, image, data) VALUES (?, ?, ?, ?, ?)");
const tooMany = (author: string) => Number(recent.get(author, Date.now() - 60_000)) >= 5;
type PublishResult = { id: number } | { status: number; error: string } | null;
const publish = db.transaction((author: string, named: boolean, alias: string | null, message: string, attachments: Attachment[]): PublishResult => {
  if (tooMany(author)) return null;
  // Reserve the name and create its first post atomically, including when two accounts race.
  if (alias !== null) {
    const existing = myAlias.get(author) as string | undefined;
    if (existing) {
      if (existing !== alias) return { status: 409, error: "Your custom username is already set. Refresh to use it." };
    } else {
      if (/^(anonymous|admin|moderator|webgfa)$/i.test(alias)) return { status: 409, error: "That username is reserved." };
      const check = checkNewUsername(alias);
      if (!check.ok) return check;
      claim.run(author, alias);
    }
  }
  const id = Number(insert.run(author, Number(named), alias, message, Date.now()).lastInsertRowid);
  attachments.forEach(({ extension, image, data }, slot) => attach.run(id, slot, extension, Number(image), data));
  return { id };
});
const details = db.prepare("SELECT author, reviewer, reviewed_at, status, note FROM board_posts WHERE id = ?");
const review = db.prepare("UPDATE board_posts SET status = ?, note = ?, reviewer = ?, reviewed_at = ? WHERE id = ?");
const remove = db.prepare("DELETE FROM board_posts WHERE id = ? AND (author = ? OR ? = 1)");

function viewer(request: FastifyRequest) {
  const session = request.cookies.uid;
  if (!session || session.startsWith("GUEST-ACCOUNT-")) return;
  const user = users.getBySessionId(session);
  return user?.username === "guest" ? undefined : user;
}

function missing(reply: FastifyReply) {
  return reply.code(404).send({ error: "This post is no longer available." });
}

export function registerMessageBoard(fastify: FastifyInstance) {
  fastify.get("/api/board", async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    const user = viewer(request);
    const query = request.query as Record<string, string>;
    const before = query.before === undefined ? Number.MAX_SAFE_INTEGER : Number(query.before);
    if (!Number.isSafeInteger(before) || before <= 0 || (query.status && !statuses.includes(query.status))) {
      return reply.code(400).send({ error: "Invalid page or status." });
    }
    const params = { viewer: user?.username ?? null, before };
    const posts = (query.status ? filtered.all({ ...params, status: query.status }) : feed.all(params)) as { id: number }[];
    return reply.send({
      username: params.viewer, alias: user ? myAlias.get(user.username) ?? null : null,
      admin: hasRole(user, "admin"), statuses,
      posts: posts.slice(0, pageSize).map(post => ({ ...post, attachments: files.all(post.id) })),
      more: posts.length > pageSize,
    });
  });

  fastify.get("/api/board/files/:id/:slot", async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    const { id, slot } = request.params as { id: string; slot: string };
    if (!Number.isSafeInteger(+id) || !Number.isSafeInteger(+slot)) return missing(reply);
    const attachment = file.get(+id, +slot) as Attachment | undefined;
    if (!attachment) return missing(reply);
    const name = `attachment-${+id}-${+slot + 1}.${attachment.extension}`;
    return reply.header("X-Content-Type-Options", "nosniff")
      .header("Content-Security-Policy", "default-src 'none'; sandbox")
      .header("Content-Disposition", `${attachment.image ? "inline" : "attachment"}; filename="${name}"`)
      .type(attachment.image ? "image/webp" : "application/octet-stream")
      .send(attachment.data);
  });

  fastify.get("/api/board/review", async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    if (!hasRole(viewer(request), "admin")) return reply.code(403).send({ error: "Admin access required." });
    const id = Number((request.query as { id?: string }).id);
    const post = Number.isSafeInteger(id) && details.get(id);
    return post ? reply.send(post) : missing(reply);
  });

  fastify.post("/api/board", { bodyLimit: 16_384 }, async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    const user = viewer(request);
    if (!user) return reply.code(401).send({ error: "Log in to post." });
    const limited = () => reply.code(429).send({ error: "You can post five times a minute. Try again shortly." });
    let body = (request.body ?? {}) as Record<string, unknown>;
    let attachments: Attachment[] = [];
    if (request.isMultipart?.()) {
      if (request.headers["x-webgfa-board"] !== "1") return reply.code(403).send({ error: "Use the board to upload files." });
      if (tooMany(user.username)) return limited();
      try {
        ({ fields: body, attachments } = await readUpload(request));
      } catch (error) {
        if (error instanceof UploadError) return reply.code(error.status).send({ error: error.message });
        throw error;
      }
      if (viewer(request)?.username !== user.username) {
        return reply.code(409).send({ error: "Your account changed. Refresh before posting." });
      }
    } else if (request.headers["content-type"]?.split(";")[0].trim() !== "application/json") {
      return reply.code(415).send({ error: "Expected JSON or a file upload." });
    }
    if (body.action === "post") {
      const message = typeof body.message === "string" ? body.message.trim() : "";
      if ((!message && !attachments.length) || message.length > 2000 || message.includes("\0")) {
        return reply.code(400).send({ error: "Attach a file or write a message of up to 2,000 characters." });
      }
      // A login change in another tab must never publish a different name than the one selected.
      if (body.alias != null && (typeof body.alias !== "string" || body.showAs != null)) {
        return reply.code(400).send({ error: "Choose one name for this post." });
      }
      if ((body.showAs != null && body.showAs !== user.username) ||
          (body.alias != null && body.account !== user.username)) {
        return reply.code(409).send({ error: "Your account changed. Refresh before posting." });
      }
      const result = publish.immediate(user.username, body.showAs === user.username, body.alias ?? null, message, attachments);
      if (!result) return limited();
      if ("error" in result) return reply.code(result.status).send({ error: result.error });
      return reply.code(201).send(result);
    }
    const { id, status } = body;
    if (typeof id !== "number" || !Number.isSafeInteger(id)) return reply.code(400).send({ error: "Missing post." });
    const admin = hasRole(user, "admin");
    if (body.action === "delete") {
      return remove.run(id, user.username, Number(admin)).changes ? reply.send({ id }) : missing(reply);
    }
    if (body.action !== "review") return reply.code(400).send({ error: "Invalid action." });
    if (!admin) return reply.code(403).send({ error: "Admin access required." });
    if (typeof status !== "string" || !statuses.includes(status)) return reply.code(400).send({ error: "Choose a status." });
    const note = typeof body.note === "string" ? body.note.trim() : "";
    if (note.length > 500 || note.includes("\0")) return reply.code(400).send({ error: "Use 500 characters or fewer for the note." });
    const publicNote = status === "Unreviewed" ? "" : note;
    if (!review.run(status, publicNote, user.username, Date.now(), id).changes) return missing(reply);
    return reply.send({ id, status, note: publicNote });
  });
}
