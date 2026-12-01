/**
 * Loose translate callback for helpers that receive a component's `t`. i18next 27 types
 * `TFunction` with strict argument tuples, so a plain `(key, options?) => string` parameter no
 * longer accepts it; two call signatures do.
 */
export interface Translate {
  (key: string): string;
  (key: string, options: Record<string, unknown>): string;
}
