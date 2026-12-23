import { useEffect, useState } from 'react';

/** Whether this page has the keyboard: a window in the background must
 *  neither mark its chat as read nor pull the cursor to itself. In the
 *  Mac app the desktop is one window among others, so "the chat window
 *  in front on the desktop" is not yet "in front of the person". */
export function usePageFocused(): boolean {
  const [focused, setFocused] = useState(() => document.hasFocus());
  useEffect(() => {
    const update = () => setFocused(document.hasFocus());
    window.addEventListener('focus', update);
    window.addEventListener('blur', update);
    return () => {
      window.removeEventListener('focus', update);
      window.removeEventListener('blur', update);
    };
  }, []);
  return focused;
}
