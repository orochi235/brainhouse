/**
 * Text color for chips whose background is computed at runtime (project
 * badges, account badges). Their backgrounds come from a hue hash or a
 * user's `.hued` theme, so no fixed text color is readable on all of
 * them — pick the ink per background instead.
 */
import { contrastRatio } from '@server/contrast.ts';

const WHITE = '#fff';
const BLACK = '#000';

/**
 * Text color for `background`: white unless it fails `minRatio`, then
 * black. Pure white/black are the endpoints on purpose — whichever of
 * the two wins always clears 4.58:1, so the AA floor holds for every
 * possible background. Unparseable input keeps white.
 */
export function readableInk(background: string, minRatio = 4.5): string {
  const onWhite = contrastRatio(WHITE, background);
  const onBlack = contrastRatio(BLACK, background);
  if (onWhite === null || onBlack === null || onWhite >= minRatio) return WHITE;
  return onBlack > onWhite ? BLACK : WHITE;
}
