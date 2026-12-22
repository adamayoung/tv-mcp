/**
 * A country code as TMDb knows it: upper case, and "UK", which people and models say, as "GB".
 * TMDb has no "UK", so left alone it reads as a country where nothing is available.
 */
export function regionCode(value: string): string {
  const code = value.toUpperCase();
  return code === 'UK' ? 'GB' : code;
}
