import { useCallback, useRef, useState } from 'react';

/** One message at a time. It clears itself after 3.5 seconds. */
export function useToast() {
  const [toast, setToast] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const showToast = useCallback((msg: string) => {
    clearTimeout(timer.current);
    setToast(msg);
    timer.current = setTimeout(() => setToast(null), 3500);
  }, []);

  return { toast, showToast };
}
