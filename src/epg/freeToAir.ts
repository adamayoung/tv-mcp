import { compact } from './view.js';

/**
 * UK free-to-air (Freeview) TV channels, as people name them. Edit freely: a name matches a Sky
 * channel whose compact name (case, punctuation, "HD" and UKTV's "U&" removed) starts with it,
 * so "BBC One" covers "BBC One EMidHD" and every regional BBC One, and "5" covers 5 HD, 5USA,
 * 5STAR and 5ACTION. Where Sky shortens the name itself, use Sky's ("BBC Parl"). Names that match nothing in a region are ignored.
 */
export const FREE_TO_AIR_CHANNELS: readonly string[] = [
  // BBC
  'BBC One',
  'BBC Two',
  'BBC Three',
  'BBC Four',
  'BBC News',
  'BBC Parl',
  'BBC Scotland',
  'BBC Alba',
  'CBBC',
  'CBeebies',
  // ITV
  'ITV1',
  'ITV2',
  'ITV3',
  'ITV4',
  'ITV Quiz',
  'STV',
  'UTV',
  // Channel 4
  'Channel 4',
  'E4',
  'More4',
  'Film4',
  '4seven',
  'S4C',
  // 5 (Sky names Channel 5 "5 HD"; 5USA, 5STAR, 5ACTION share the prefix)
  '5',
  // UKTV (Sky names them "U&Dave" and so on)
  'Dave',
  'Drama',
  'Yesterday',
  // Warner Bros. Discovery
  'Quest',
  'Really',
  'DMAX',
  'Food Network',
  'Food Netwrk', // the +1
  'TLC', // took HGTV's place in January 2026
  // News and others
  'Sky News',
  'Sky Arts',
  'GB News',
  'Sky Mix', // was Pick until October 2023
  'Challenge',
  'Talking Pictures',
  'Legend',
  'Great!',
  'G! Mystery', // Great! Mystery+1
  'Blaze',
  'PBS America',
  'Together',
  'That’s TV',
];

const KEYS = FREE_TO_AIR_CHANNELS.map((name) => compact(name.replace(/’/g, "'"))).filter(
  (key) => key !== '',
);

/** True when a Sky channel name is one of the free-to-air channels. */
export function isFreeToAir(skyName: string): boolean {
  const key = compact(skyName);
  const keys = key.startsWith('uand') ? [key, key.slice(4)] : [key];
  return keys.some((candidate) => KEYS.some((wanted) => candidate.startsWith(wanted)));
}
