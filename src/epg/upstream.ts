import { z } from 'zod';

/**
 * The published Popcorn EPG files, as far as this server reads them. Unknown fields are
 * dropped by zod; optional fields are absent, never null.
 */

export const EPG_BASE_URL = 'https://epg.adam-young.co.uk/';

/** The files the store will fetch. Anything else in the manifest is ignored. */
export const FILE_PATH = /^(?:channels\.json|regions\.json|schedules\/\d{8}\.json)$/;

export const Manifest = z.object({
  // No days at all is a publisher fault: refusing it keeps the last good guide.
  dates: z
    .array(z.string().regex(/^\d{8}$/))
    .min(1)
    .max(31),
  files: z
    .array(
      z.object({
        path: z.string().max(100),
        hash: z.string().max(128),
        bytes: z.number().int().nonnegative().optional(),
      }),
    )
    .max(100),
  generatedAt: z.string().max(40),
});
export type Manifest = z.infer<typeof Manifest>;

const RegionRef = z.object({ bouquet: z.number().int(), subBouquet: z.number().int() });

export const RegionsFile = z.object({
  regions: z
    .array(
      RegionRef.extend({
        name: z.string().max(100),
        isHD: z.boolean(),
        nation: z.string().max(50).optional(),
      }),
    )
    .max(1000),
});
export type RegionsFile = z.infer<typeof RegionsFile>;

export const ChannelsFile = z.object({
  channels: z
    .array(
      z.object({
        sid: z.string().max(20),
        name: z.string().max(100),
        type: z.string().max(20),
        isHD: z.boolean().optional(),
        channelNumbers: z
          .array(
            z.object({
              channelNumber: z.string().max(10),
              regions: z.array(RegionRef).max(1000),
            }),
          )
          .max(50),
      }),
    )
    .max(5000),
});
export type ChannelsFile = z.infer<typeof ChannelsFile>;

export const UpstreamProgramme = z.object({
  title: z.string(),
  startTime: z.number().int(),
  duration: z.number().int().nonnegative(),
  description: z.string().optional(),
  seasonNumber: z.number().int().optional(),
  episodeNumber: z.number().int().optional(),
  isPremiere: z.boolean().optional(),
  tmdbMovieID: z.number().int().optional(),
  tmdbTVSeriesID: z.number().int().optional(),
  genres: z.array(z.string()).max(20).optional(),
  certification: z.string().max(10).optional(),
  voteAverage: z.number().optional(),
  voteCount: z.number().optional(),
});
export type UpstreamProgramme = z.infer<typeof UpstreamProgramme>;

export const ScheduleFile = z.object({
  date: z.string().regex(/^\d{8}$/),
  channels: z
    .array(z.object({ sid: z.string().max(20), programmes: z.array(UpstreamProgramme).max(2000) }))
    .max(5000),
});
export type ScheduleFile = z.infer<typeof ScheduleFile>;
