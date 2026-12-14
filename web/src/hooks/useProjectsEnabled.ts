import { useEffect, useState } from 'react';
import { api } from '../lib/api';

/** Whether projects are switched on (config projects.enabled). The
 *  Projects tile follows the server's 503 gate, like the wiki tile. */
export function useProjectsEnabled(): boolean {
  const [enabled, setEnabled] = useState(false);
  useEffect(() => {
    let cancelled = false;
    void api.projectsFeature().then((f) => {
      if (!cancelled) setEnabled(f.enabled);
    });
    return () => {
      cancelled = true;
    };
  }, []);
  return enabled;
}
