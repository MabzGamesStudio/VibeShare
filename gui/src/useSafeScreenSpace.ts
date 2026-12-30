// React binding for the global safe screen space. Kept out of safeScreenSpace.ts so the
// pure storage/clamping helpers can be tested in the Node test tsconfig (a React import
// pulls in the DOM lib, which conflicts with the Node fetch/Buffer types).
import { useEffect, useState } from 'react';
import { readSafeScreenSpace, subscribeSafeScreenSpace, type SafeScreenSpace } from './safeScreenSpace';

/** A React hook that re-renders when the global safe space changes (this tab or another). */
export function useSafeScreenSpace(): SafeScreenSpace {
  const [space, setSpace] = useState<SafeScreenSpace>(() => readSafeScreenSpace());
  useEffect(() => subscribeSafeScreenSpace((next) => setSpace(next)), []);
  return space;
}
