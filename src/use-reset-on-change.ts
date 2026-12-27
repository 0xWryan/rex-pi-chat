import {useEffect, useRef} from 'react';

// Reset transient UI on a change of identity, even if the reset callback changes every render.
export function useResetOnChange(keys: readonly unknown[], reset: () => void) {
  const previous = useRef(keys);
  useEffect(() => {
    const changed =
      keys.length !== previous.current.length || keys.some((key, i) => !Object.is(previous.current[i], key));
    previous.current = keys;
    if (changed) reset();
  });
}
