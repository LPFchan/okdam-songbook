import { z } from "zod";
import { performerOrder, type PerformerId } from "./performers.js";

export const userRoleSchema = z.literal("allowed");
export const performerIdSchema = z.enum(performerOrder);

export const recommendedKeySchema = z.object({
  baseMode: z.enum(["original", "male", "female"]),
  offset: z.number().int().min(-12).max(12)
});

// Editable song field validators without defaults or transforms so partial
// updates never materialize defaults on omitted keys (Zod v4 applies defaults
// inside `.partial()`) and MCP JSON Schema generation stays representable.
export const songFieldShapes = {
  tjNumber: z.string().trim().regex(/^\d*$/u),
  damNumber: z.string().trim().regex(/^(?:\d{4}-\d{2})?$/u),
  title: z.string().trim().min(1).max(300),
  titleReadingKo: z.string().trim().max(300),
  artist: z.string().trim().min(1).max(300),
  artistReadingKo: z.string().trim().max(300),
  country: z.string().trim().max(80),
  recommendedKey: recommendedKeySchema.nullable(),
  performerIds: z.array(performerIdSchema),
  memo: z.string().trim().max(4000),
  sourceType: z.string().trim().max(80),
  sourceReference: z.string().trim().max(300)
};

export const dedupPerformerIds = (ids: PerformerId[]): PerformerId[] => Array.from(new Set(ids));

export const songSchema = z.object({
  id: z.string().min(1),
  tjNumber: songFieldShapes.tjNumber.default(""),
  damNumber: songFieldShapes.damNumber.default(""),
  title: songFieldShapes.title,
  titleReadingKo: songFieldShapes.titleReadingKo.default(""),
  artist: songFieldShapes.artist,
  artistReadingKo: songFieldShapes.artistReadingKo.default(""),
  country: songFieldShapes.country.default(""),
  recommendedKey: songFieldShapes.recommendedKey.default(null),
  performerIds: songFieldShapes.performerIds.default([]).transform(dedupPerformerIds),
  memo: songFieldShapes.memo.default(""),
  sourceType: songFieldShapes.sourceType.default(""),
  sourceReference: songFieldShapes.sourceReference.default(""),
  createdByName: z.string().trim().max(80).default(""),
  createdAt: z.string().trim().default(""),
  updatedByName: z.string().trim().max(80).default(""),
  updatedAt: z.string().trim().default(""),
  deletedAt: z.string().trim().default(""),
  version: z.number().int().nonnegative().default(1),
  lastPerformedAt: z.string().trim().default(""),
  lastPerformedByName: z.string().trim().max(80).optional(),
  performanceCount: z.number().int().nonnegative().default(0)
});

export const performanceSchema = z.object({
  id: z.string().min(1),
  songId: z.string().min(1),
  performedAt: z.string().min(1),
  keySelection: recommendedKeySchema.nullable().default(null),
  memo: z.string().trim().max(1000).optional().default(""),
  createdByName: z.string().trim().max(80).optional().default(""),
  createdAt: z.string().trim().optional().default(""),
  cancelledAt: z.string().trim().optional().default(""),
  clientRequestId: z.string().min(1),
  version: z.number().int().nonnegative().default(1)
});

export const currentUserSchema = z.object({
  subject: z.string().min(1),
  email: z.string().email(),
  displayName: z.string().min(1),
  role: userRoleSchema
});

export const favoriteListSchema = z.object({
  ownerSubject: z.string().min(1),
  songIds: z.array(z.string().min(1))
});

export const favoriteSetRequestSchema = z.object({
  songId: z.string().min(1),
  favorite: z.boolean(),
  clientRequestId: z.string().uuid()
});

export const favoriteSetResultSchema = z.object({
  ownerSubject: z.string().min(1),
  songId: z.string().min(1),
  favorite: z.boolean()
});

export const publicDataSchema = z.object({
  songs: z.array(songSchema),
  serverVersion: z.string().min(1),
  updatedAt: z.string().min(1)
});

export const apiErrorSchema = z.object({
  code: z.enum([
    "BAD_REQUEST",
    "UNAUTHORIZED",
    "FORBIDDEN",
    "NOT_FOUND",
    "CONFLICT",
    "DUPLICATE_TJ_NUMBER",
    "DUPLICATE_DAM_NUMBER",
    "VALIDATION_ERROR",
    "RATE_LIMITED",
    "AI_NOT_CONFIGURED",
    "EXTERNAL_API_ERROR",
    "TJ_UPSTREAM_ERROR",
    "TJ_PARSER_ERROR",
    "TJ_RATE_LIMITED",
    "DAM_UPSTREAM_ERROR",
    "DAM_RATE_LIMITED",
    "SHEET_SCHEMA_ERROR",
    "INTERNAL_ERROR"
  ]),
  message: z.string(),
  details: z.unknown().nullable().default(null)
});

export const apiResponseSchema = z.object({
  ok: z.boolean(),
  data: z.unknown().nullable(),
  error: apiErrorSchema.nullable(),
  requestId: z.string().min(1),
  serverTime: z.string().min(1)
});

export type UserRole = z.infer<typeof userRoleSchema>;
export type RecommendedKey = z.infer<typeof recommendedKeySchema>;
export type Song = z.infer<typeof songSchema>;
export type Performance = z.infer<typeof performanceSchema>;
export type CurrentUser = z.infer<typeof currentUserSchema>;
export type FavoriteList = z.infer<typeof favoriteListSchema>;
export type FavoriteSetRequest = z.infer<typeof favoriteSetRequestSchema>;
export type FavoriteSetResult = z.infer<typeof favoriteSetResultSchema>;
export type PublicData = z.infer<typeof publicDataSchema>;
