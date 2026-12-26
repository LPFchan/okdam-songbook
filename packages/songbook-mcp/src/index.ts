import { createMcpHandler, McpServer, type AuthInfo, type McpRequestContext } from "@modelcontextprotocol/server";
import {
  DAM_MAX_PAGE_SIZE,
  damSongCandidateSchema,
  performanceCancelRequestSchema,
  performanceCreateRequestSchema,
  songCreateRequestSchema,
  songFieldShapes,
  songUpdateRequestSchema,
  tjSongCandidateSchema,
  type McpScope,
  type McpProtocolRevision,
  type RequiredBearerMcpMountOptions
} from "@songbook/shared";
import type { DamAdapter, RequestActor, SongbookService, TjAdapter } from "@songbook/server-core";
import { combinedSongSearch } from "@songbook/server-core";
import { z } from "zod";

export interface StatelessMcpContract {
  revision: McpProtocolRevision;
  scopes: McpScope[];
  mount: RequiredBearerMcpMountOptions;
}

export interface McpVerifiedPrincipal {
  actor: RequestActor;
  userId: string;
  scopes: McpScope[];
}

export interface SongbookMcpHandlerOptions {
  service: SongbookService;
  tj?: TjAdapter;
  dam?: DamAdapter;
}

export type McpToolAccess = "read" | "write";

export interface McpToolPolicyEntry {
  readonly access: McpToolAccess;
  readonly requiredScope: McpScope | null;
}

export const mcpToolPolicy = {
  catalog: { access: "read", requiredScope: "songbook:read" },
  search_songs: { access: "read", requiredScope: "songbook:read" },
  get_song: { access: "read", requiredScope: "songbook:read" },
  record_performance: { access: "write", requiredScope: "songbook:write" },
  cancel_performance: { access: "write", requiredScope: "songbook:write" },
  create_song: { access: "write", requiredScope: "songbook:write" },
  update_song: { access: "write", requiredScope: "songbook:write" },
  delete_song: { access: "write", requiredScope: "songbook:write" }
} as const satisfies Record<string, McpToolPolicyEntry>;

export type McpToolName = keyof typeof mcpToolPolicy;

export const mcpPackage = "@songbook/mcp" as const;

export const mcpContract: StatelessMcpContract = {
  revision: "2026-07-28",
  scopes: ["songbook:read", "songbook:write"],
  mount: {
    authentication: "required-bearer",
    path: "/mcp",
    audience: "songbook-mcp",
    stateless: true
  }
};

export function mcpToolPolicyFor(name: string): McpToolPolicyEntry | null {
  return Object.hasOwn(mcpToolPolicy, name) ? mcpToolPolicy[name as McpToolName] : null;
}

export function mcpRequiredScopeForBody(body: unknown): McpScope | null | undefined {
  if (!body || typeof body !== "object" || Array.isArray(body)) return undefined;
  const message = body as { method?: unknown; params?: unknown };
  if (message.method !== "tools/call" || !message.params || typeof message.params !== "object" || Array.isArray(message.params)) return null;
  const name = (message.params as { name?: unknown }).name;
  if (typeof name !== "string") return undefined;
  return mcpToolPolicyFor(name)?.requiredScope;
}

const catalogInput = z.object({
  limit: z.number().int().positive().max(100).default(50),
  cursor: z.string().regex(/^\d{1,6}$/u).optional()
});

const searchInput = z.object({
  query: z.string().max(200).default(""),
  limit: z.number().int().positive().max(100).default(25),
  includeTj: z.boolean().default(true),
  includeDam: z.boolean().default(false)
});

const getSongInput = z.object({ id: z.string().min(1).max(200) });

const performanceInput = performanceCreateRequestSchema.omit({ expectedVersion: true }).extend({
  songId: z.string().min(1).max(200)
});

const cancelInput = performanceCancelRequestSchema.extend({
  performanceId: z.string().min(1).max(200),
  expectedVersion: z.number().int().nonnegative().default(1)
});

const createSongInput = z.object({
  tjNumber: songFieldShapes.tjNumber.default(""),
  damNumber: songFieldShapes.damNumber.default(""),
  title: songFieldShapes.title.optional(),
  titleReadingKo: songFieldShapes.titleReadingKo.default(""),
  artist: songFieldShapes.artist.optional(),
  artistReadingKo: songFieldShapes.artistReadingKo.default(""),
  country: songFieldShapes.country.default(""),
  recommendedKey: songFieldShapes.recommendedKey.default(null),
  performerIds: songFieldShapes.performerIds.default([]),
  memo: songFieldShapes.memo.default(""),
  sourceType: songFieldShapes.sourceType.default(""),
  sourceReference: songFieldShapes.sourceReference.default(""),
  clientRequestId: z.string().uuid(),
  tjCandidate: tjSongCandidateSchema.optional(),
  damCandidate: damSongCandidateSchema.optional()
}).refine((value) => Boolean(value.tjCandidate || value.damCandidate || (value.title && value.artist)), {
  message: "title and artist are required unless tjCandidate or damCandidate is supplied"
});

const updateSongInput = z.object({
  ...z.object(songFieldShapes).partial().shape,
  id: z.string().min(1).max(200).optional(),
  songId: z.string().min(1).max(200).optional(),
  clientRequestId: z.string().uuid()
}).refine((value) => Boolean(value.id || value.songId), { message: "id or songId is required" });

const deleteSongInput = z.object({
  id: z.string().min(1).max(200).optional(),
  songId: z.string().min(1).max(200).optional(),
  clientRequestId: z.string().uuid()
}).refine((value) => Boolean(value.id || value.songId), { message: "id or songId is required" });

function principalFromContext(authInfo: AuthInfo | undefined): McpVerifiedPrincipal | null {
  const value = authInfo?.extra?.songbookPrincipal;
  if (!value || typeof value !== "object") return null;
  const candidate = value as Partial<McpVerifiedPrincipal>;
  if (!candidate.actor || typeof candidate.actor !== "object") return null;
  const actor = candidate.actor as Partial<RequestActor>;
  if (typeof actor.email !== "string" || !actor.email) return null;
  if (typeof candidate.userId !== "string" || !candidate.userId) return null;
  if (!Array.isArray(candidate.scopes) || !candidate.scopes.every((scope) => typeof scope === "string")) return null;
  return {
    actor: {
      subject: typeof actor.subject === "string" && actor.subject ? actor.subject : undefined,
      email: actor.email,
      displayName: typeof actor.displayName === "string" ? actor.displayName : actor.email
    },
    userId: candidate.userId,
    scopes: candidate.scopes as McpScope[]
  };
}

function result(data: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify({ ok: true, data }) }],
    structuredContent: { ok: true, data }
  };
}

function failure(error: unknown) {
  const value = error as { code?: unknown; message?: unknown; issues?: unknown };
  const validation = Array.isArray(value?.issues);
  const code = validation ? "VALIDATION_ERROR" : typeof value.code === "string" ? value.code : "INTERNAL_ERROR";
  const message = validation ? "입력 형식이 올바르지 않아." : typeof value.message === "string" ? value.message : "요청을 처리하지 못했어.";
  const data = { ok: false, error: { code, message } };
  return {
    isError: true,
    content: [{ type: "text" as const, text: JSON.stringify(data) }],
    structuredContent: data
  };
}

function guarded(authInfo: AuthInfo | undefined, toolName: McpToolName): McpVerifiedPrincipal {
  const policy = mcpToolPolicy[toolName];
  const principal = principalFromContext(authInfo);
  if (!principal) {
    throw Object.assign(new Error("Bearer authentication is required"), { code: "UNAUTHORIZED" });
  }
  if (policy.requiredScope && !principal.scopes.includes(policy.requiredScope)) {
    throw Object.assign(new Error("The token does not grant the requested scope"), { code: "FORBIDDEN" });
  }
  return principal;
}

class ToolLifecycle {
  private active = 0;
  private sealed = false;
  private readonly settledPromise: Promise<void>;
  private settle!: () => void;

  constructor() {
    this.settledPromise = new Promise<void>((resolve) => { this.settle = resolve; });
  }

  async run<T>(task: () => Promise<T>): Promise<T> {
    this.active += 1;
    try {
      return await task();
    } finally {
      this.active -= 1;
      this.maybeSettle();
    }
  }

  seal(): void {
    this.sealed = true;
    this.maybeSettle();
  }

  settled(): Promise<void> {
    return this.settledPromise;
  }

  private maybeSettle(): void {
    if (this.sealed && this.active === 0) this.settle();
  }
}

function runTrackedTool<T>(lifecycle: ToolLifecycle | undefined, task: () => Promise<T>): Promise<T> {
  return lifecycle ? lifecycle.run(task) : task();
}

async function damSearch(options: SongbookMcpHandlerOptions, query: string, limit: number) {
  if (!options.dam) return { state: "unavailable", candidates: [], hasMore: false, error: null };
  if (query.trim().length < 2) return { state: "skipped_short_query", candidates: [], hasMore: false, error: null };
  try {
    const found = await options.dam.search({ query, page: 1, pageSize: Math.min(limit, DAM_MAX_PAGE_SIZE) });
    const candidates = await Promise.all(found.candidates.map(async (candidate) => {
      const saved = await options.service.checkDuplicate({ damNumber: candidate.damNumber, title: candidate.title, artist: candidate.artist });
      return { ...candidate, alreadySaved: Boolean(saved?.damNumber), savedSongId: saved?.id ?? null };
    }));
    return { state: "searched", candidates, hasMore: found.hasMore, error: null };
  } catch (error) {
    const code = (error as { code?: unknown }).code === "DAM_RATE_LIMITED" ? "DAM_RATE_LIMITED" : "DAM_UPSTREAM_ERROR";
    return { state: "failed", candidates: [], hasMore: false, error: { code, retryable: true } };
  }
}

function registerTools(
  server: McpServer,
  options: SongbookMcpHandlerOptions,
  authInfo: AuthInfo | undefined,
  lifecycle?: ToolLifecycle
): void {
  server.registerTool("catalog", {
    title: "Songbook catalog",
    description: "List the current public Songbook catalog.",
    inputSchema: catalogInput
  }, (input) => runTrackedTool(lifecycle, async () => {
    try {
      guarded(authInfo, "catalog");
      const songs = await options.service.catalog();
      const offset = input.cursor ? Number(input.cursor) : 0;
      const page = songs.slice(offset, offset + input.limit);
      return result({ songs: page, total: songs.length, nextCursor: offset + page.length < songs.length ? String(offset + page.length) : null });
    } catch (error) {
      return failure(error);
    }
  }));

  server.registerTool("search_songs", {
    title: "Search songs",
    description: "Search saved songs and, for eligible authenticated queries, continue through TJ. Set includeDam to also search DAM (Japanese karaoke).",
    inputSchema: searchInput
  }, (input) => runTrackedTool(lifecycle, async () => {
    try {
      guarded(authInfo, "search_songs");
      const combined = await combinedSongSearch({
        service: options.service,
        tj: options.tj,
        query: input.query,
        limit: input.limit,
        includeTj: input.includeTj,
        authenticated: true
      });
      if (!input.includeDam) return result(combined);
      return result({ ...combined, dam: await damSearch(options, input.query, input.limit) });
    } catch (error) {
      return failure(error);
    }
  }));

  server.registerTool("get_song", {
    title: "Get song",
    description: "Get one active public saved song by id.",
    inputSchema: getSongInput
  }, (input) => runTrackedTool(lifecycle, async () => {
    try {
      guarded(authInfo, "get_song");
      const song = await options.service.getSong(input.id);
      if (!song) throw Object.assign(new Error("곡을 찾을 수 없어."), { code: "NOT_FOUND" });
      return result(song);
    } catch (error) {
      return failure(error);
    }
  }));

  server.registerTool("record_performance", {
    title: "Record performance",
    description: "Record that an allowlisted user sang a song.",
    inputSchema: performanceInput
  }, (input) => runTrackedTool(lifecycle, async () => {
    try {
      const principal = guarded(authInfo, "record_performance");
      return result(await options.service.createPerformance(principal.actor, {
        songId: input.songId,
        performedAt: input.performedAt,
        keySelection: input.keySelection,
        memo: input.memo,
        clientRequestId: input.clientRequestId
      }));
    } catch (error) {
      return failure(error);
    }
  }));

  server.registerTool("cancel_performance", {
    title: "Cancel performance",
    description: "Cancel one performance record.",
    inputSchema: cancelInput
  }, (input) => runTrackedTool(lifecycle, async () => {
    try {
      const principal = guarded(authInfo, "cancel_performance");
      return result(await options.service.cancelPerformance(principal.actor, {
        performanceId: input.performanceId,
        expectedVersion: input.expectedVersion,
        clientRequestId: input.clientRequestId
      }));
    } catch (error) {
      return failure(error);
    }
  }));

  server.registerTool("create_song", {
    title: "Create song",
    description: "Create a manual song or add a TJ or DAM candidate with a structured duplicate outcome. A DAM candidate whose name matches a saved song without a DAM number is linked to that song.",
    inputSchema: createSongInput
  }, (input) => runTrackedTool(lifecycle, async () => {
    try {
      const principal = guarded(authInfo, "create_song");
      if (input.damCandidate) {
        return result(await options.service.createDamSong(principal.actor, input.damCandidate, input.clientRequestId));
      }
      if (input.tjCandidate) {
        return result(await options.service.createTjSong(principal.actor, input.tjCandidate, input.clientRequestId));
      }
      const parsed = songCreateRequestSchema.parse({
        ...input,
        createdByName: principal.actor.displayName ?? principal.actor.email,
        updatedByName: principal.actor.displayName ?? principal.actor.email
      });
      return result(await options.service.createSongOutcome(principal.actor, parsed));
    } catch (error) {
      return failure(error);
    }
  }));

  server.registerTool("update_song", {
    title: "Update song",
    description: "Update one saved song. Send only the fields to change; others keep their saved values.",
    inputSchema: updateSongInput
  }, (input) => runTrackedTool(lifecycle, async () => {
    try {
      const principal = guarded(authInfo, "update_song");
      const parsed = songUpdateRequestSchema.parse({
        ...input,
        id: input.id ?? input.songId,
        updatedByName: principal.actor.displayName ?? principal.actor.email
      });
      return result(await options.service.updateSong(principal.actor, parsed));
    } catch (error) {
      return failure(error);
    }
  }));

  server.registerTool("delete_song", {
    title: "Delete song",
    description: "Permanently delete one saved song.",
    inputSchema: deleteSongInput
  }, (input) => runTrackedTool(lifecycle, async () => {
    try {
      const principal = guarded(authInfo, "delete_song");
      return result(await options.service.deleteSong(principal.actor, {
        id: (input.id ?? input.songId)!,
        clientRequestId: input.clientRequestId
      }));
    } catch (error) {
      return failure(error);
    }
  }));
}

/**
 * MCP SDK v2's factory is deliberately per exchange. With no session id
 * generator and the SDK's stateless legacy fallback, every request is
 * independently reconstructible after a process restart.
 */
export function createSongbookMcpHandler(options: SongbookMcpHandlerOptions) {
  const lifecycles = new WeakMap<Request, ToolLifecycle>();
  const handler = createMcpHandler((context: McpRequestContext) => {
    // The tool list is the same for every admitted caller, but a 2026-07-28
    // client caches per the hint and `private` keeps a shared cache out of it.
    const server = new McpServer({ name: "songbook", version: "0.1.0" }, {
      cacheHints: { "tools/list": { ttlMs: 300_000, cacheScope: "private" } }
    });
    registerTools(server, options, context.authInfo, context.requestInfo ? lifecycles.get(context.requestInfo) : undefined);
    return server;
  }, { legacy: "stateless", responseMode: "json" });
  return Object.assign(handler, {
    async fetchAndWaitForTools(request: Request, requestOptions?: Parameters<typeof handler.fetch>[1]): Promise<Response> {
      const lifecycle = new ToolLifecycle();
      lifecycles.set(request, lifecycle);
      try {
        return await handler.fetch(request, requestOptions);
      } finally {
        lifecycle.seal();
        await lifecycle.settled();
        lifecycles.delete(request);
      }
    }
  });
}

export function authInfoForPrincipal(principal: McpVerifiedPrincipal, accessToken: string): AuthInfo {
  return {
    token: accessToken,
    clientId: principal.userId,
    scopes: principal.scopes,
    extra: { songbookPrincipal: principal }
  };
}
