// Images window — the human entrance to image generation.
//
// Left: the form. Right: everything generated so far, newest first,
// with the prompt and specs that produced it. Agents reach the same
// core through the `image_generate` tool, so what can be set here is
// exactly what they can set.
//
// The form is built from the SELECTED MODEL's capabilities, fetched
// per model. A field the provider pins down becomes a dropdown; a
// field it says nothing about becomes free text, because "we don't
// know" must not present as "nothing allowed" — that would make a
// perfectly valid model look broken.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle, Check, Copy, Download, Film, Image as ImageIcon, Loader2, RefreshCw, Search,
  Trash2, Wand2, ZoomIn,
} from 'lucide-react';
import { useFileViewOpener } from './FileViewContext';
import { notePanelState, pick, takePanelState } from '../lib/panel-state';
import { copyTextOrSelect, type CopyOutcome } from '../lib/copy-to-clipboard';
import {
  api,
  type ImageCapabilities,
  type ImageModelOption,
  type ImageRecordDto,
  type MediaRecordDto,
  type GenerateVideoBody,
  type ModelParamInfo,
  type VideoMediaSummary,
  type VideoStatusResponse,
  type ImagesStatus,
  type ImageSpecField,
} from '../lib/api';

/** Order shown in the form. Matches how people describe an image:
 *  shape first, then how big, then how good. */
/** Gallery items per page — the server default. */
const MEDIA_PAGE = 60;

const SPEC_FIELDS: Array<{ key: ImageSpecField; label: string; placeholder: string }> = [
  { key: 'aspect_ratio', label: 'Aspect ratio', placeholder: 'e.g. 16:9' },
  // Two vocabularies for the same thing, and which one a model speaks
  // is its own business: some take a tier ("2K"), some explicit pixels,
  // some both. Every field here is hidden unless the selected model
  // actually accepts it, so offering all of them costs nothing.
  { key: 'size', label: 'Size (pixels)', placeholder: 'e.g. 1024x1792' },
  { key: 'resolution', label: 'Resolution', placeholder: 'e.g. 2K' },
  { key: 'quality', label: 'Quality', placeholder: 'e.g. medium' },
  { key: 'output_format', label: 'Format', placeholder: 'e.g. png' },
  { key: 'background', label: 'Background', placeholder: 'e.g. transparent' },
];

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

export function formatCost(usd?: number): string | null {
  if (usd === undefined) return null;
  // Sub-cent generations are common; two decimals would show 0.00 and
  // read as free.
  return usd < 0.01 ? `<$0.01` : `$${usd.toFixed(2)}`;
}

export function formatWhen(iso: string): string {
  const d = new Date(iso);
  return `${d.toLocaleDateString()} ${d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
}

export function specSummary(specs: Record<string, string | number | undefined>): string {
  return SPEC_FIELDS.map((f) => specs[f.key])
    .filter((v): v is string => typeof v === 'string' && v.length > 0)
    .join(' · ');
}

/** The string fields of a brought object; anything else is dropped. */
function stringsOf(v: unknown): Record<string, string> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
  return Object.fromEntries(Object.entries(v).filter((e): e is [string, string] => typeof e[1] === 'string'));
}

export function MediaWindow() {
  // What it showed in the window it came from (panel-state.ts).
  const [start] = useState(() => takePanelState('media'));
  const [status, setStatus] = useState<ImagesStatus | null>(null);
  const [model, setModel] = useState<string | null>(() => pick(start, 'model', '') || null);
  const [caps, setCaps] = useState<ImageCapabilities | null>(null);

  const [prompt, setPrompt] = useState<string>(() => pick(start, 'prompt', ''));
  const [specs, setSpecs] = useState<Partial<Record<ImageSpecField, string>>>(() => stringsOf(start.specs) as Partial<Record<ImageSpecField, string>>);
  const [count, setCount] = useState<number>(() => Math.max(1, Math.min(10, Math.floor(pick(start, 'count', 1)))));
  const [seed, setSeed] = useState<string>(() => pick(start, 'seed', '').replace(/[^0-9]/g, ''));

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [images, setImages] = useState<MediaRecordDto[]>([]);
  const [total, setTotal] = useState(0);
  const [totalBytes, setTotalBytes] = useState(0);
  const [query, setQuery] = useState<string>(() => pick(start, 'query', ''));
  const openFileView = useFileViewOpener();
  /** Which medium the gallery shows, and which one the form makes. */
  const [kindFilter, setKindFilter] = useState<'all' | 'image' | 'video'>(() => pick<'all' | 'image' | 'video'>(start, 'kindFilter', 'all', ['all', 'image', 'video']));
  /** Starts on whatever is actually configured. Landing on an empty
   *  image form because images happen to be listed first would be the
   *  same "switch that does nothing" the tool list already avoids. */
  const [mode, setMode] = useState<'image' | 'video'>(() => pick<'image' | 'video'>(start, 'mode', 'image', ['image', 'video']));
  const [video, setVideo] = useState<VideoStatusResponse | null>(null);
  const [videoModel, setVideoModel] = useState<string>(() => pick(start, 'videoModel', ''));
  const [seconds, setSeconds] = useState<string>(() => pick(start, 'seconds', ''));
  const [videoSpecs, setVideoSpecs] = useState<{ aspect_ratio?: string; size?: string }>(() => {
    const v = stringsOf(start.videoSpecs);
    return { ...(v.aspect_ratio ? { aspect_ratio: v.aspect_ratio } : {}), ...(v.size ? { size: v.size } : {}) };
  });
  /** Files picked for the video form, by media type. Cleared when the
   *  model changes, because another model takes other inputs. */
  const [videoFiles, setVideoFiles] = useState<Record<string, File[]>>({});
  const [videoParams, setVideoParams] = useState<Record<string, string>>(() => stringsOf(start.videoParams));
  /** Bumped to empty the file pickers themselves (they are uncontrolled). */
  const [pickerReset, setPickerReset] = useState(0);
  const [reloadTick, setReloadTick] = useState(0);
  const [selected, setSelected] = useState<MediaRecordDto | null>(null);

  const promptRef = useRef<HTMLTextAreaElement | null>(null);

  // What it shows and how it is set, for a move to the other window.
  // Picked files cannot go along, so the window stays while there are any.
  const filesPicked = Object.values(videoFiles).some((f) => f.length > 0);
  useEffect(() => {
    notePanelState('media', {
      state: { mode, kindFilter, query, prompt, model: model ?? '', specs, count, seed, videoModel, seconds, videoSpecs, videoParams },
      ...(busy
        ? { blocked: 'Something is being made right now. Move the window when it is done.' }
        : filesPicked
          ? { blocked: 'Files picked for the video cannot move to another window. Remove them first, or pick them again there.' }
          : {}),
    });
  }, [mode, kindFilter, query, prompt, model, specs, count, seed, videoModel, seconds, videoSpecs, videoParams, busy, filesPicked]);

  const models: ImageModelOption[] = useMemo(() => status?.models ?? [], [status]);

  useEffect(() => {
    void api
      .imagesStatus()
      .then((s) => {
        setStatus(s);
        // One brought from the other window that is gone meanwhile falls back too.
        setModel((m) => (m && s.models?.some((x) => x.name === m) ? m : (s.models?.[0]?.name ?? null)));
      })
      .catch((err) => setError((err as Error).message));
  }, []);

  // The gallery loads a page at a time; scrolling to the end (or "Load
  // more") fetches the next. A refresh (new media, window focus, the
  // reload button) keeps as many items as were already shown, so it
  // does not throw you back to the first page.
  const shownRef = useRef(0);
  shownRef.current = images.length;
  const queryRef = useRef(query);
  queryRef.current = query;
  const [loadingMore, setLoadingMore] = useState(false);
  const loadingMoreRef = useRef(false);

  const reload = useCallback(async (q: string, want = MEDIA_PAGE) => {
    try {
      const items: MediaRecordDto[] = [];
      let res: Awaited<ReturnType<typeof api.media>> | null = null;
      while (items.length < want) {
        res = await api.media({
          ...(q ? { query: q } : {}),
          ...(kindFilter !== 'all' ? { kind: kindFilter } : {}),
          limit: Math.min(200, want - items.length),
          offset: items.length,
        });
        items.push(...res.items);
        if (res.items.length === 0 || items.length >= res.total) break;
      }
      if (!res) return;
      setImages(items);
      setTotal(res.total);
      setTotalBytes(res.totalBytes);
    } catch (err) {
      setError((err as Error).message);
    }
  }, [kindFilter]);

  const loadMore = useCallback(async () => {
    if (loadingMoreRef.current || shownRef.current >= total) return;
    loadingMoreRef.current = true;
    setLoadingMore(true);
    try {
      const q = queryRef.current;
      const res = await api.media({
        ...(q ? { query: q } : {}),
        ...(kindFilter !== 'all' ? { kind: kindFilter } : {}),
        limit: MEDIA_PAGE,
        offset: shownRef.current,
      });
      // Media that arrived meanwhile shifts the offsets by a few: skip
      // what is already shown rather than showing it twice.
      setImages((cur) => {
        const seen = new Set(cur.map((m) => m.id));
        return [...cur, ...res.items.filter((m) => !seen.has(m.id))];
      });
      setTotal(res.total);
      setTotalBytes(res.totalBytes);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      loadingMoreRef.current = false;
      setLoadingMore(false);
    }
  }, [kindFilter, total]);

  useEffect(() => {
    void reload(queryRef.current, Math.max(MEDIA_PAGE, shownRef.current));
  }, [reload, reloadTick]);

  // Debounced search — the gallery reads every record, and a request
  // per keystroke would be wasteful for no gain in responsiveness. A
  // new search or filter starts again at the first page.
  useEffect(() => {
    const t = setTimeout(() => void reload(query), 250);
    return () => clearTimeout(t);
  }, [query, reload]);

  // Switching models replaces the spec vocabulary. Values that the new
  // model also accepts are kept, the rest fall back to its defaults —
  // retyping "16:9" after every model switch would be busywork.
  useEffect(() => {
    if (!model) return;
    let cancelled = false;
    void api
      .imageCapabilities(model)
      .then((c) => {
        if (cancelled) return;
        setCaps(c);
        setSpecs((prev) => {
          const next: Partial<Record<ImageSpecField, string>> = {};
          for (const { key } of SPEC_FIELDS) {
            // A model that doesn't take the field gets nothing carried
            // over, or the request would be rejected for a value the
            // form no longer even shows.
            if (c.supported && !c.supported.includes(key)) continue;
            const allowed = c.values[key];
            const current = prev[key];
            if (current && (!allowed || allowed.includes(current))) next[key] = current;
            else if (c.defaults[key]) next[key] = c.defaults[key];
          }
          return next;
        });
      })
      .catch(() => {
        if (!cancelled) setCaps(null);
      });
    return () => {
      cancelled = true;
    };
  }, [model]);

  const maxN = caps?.maxN ?? 10;
  // Settings brought from the other window that this model or this
  // server no longer offers fall back, as a model switch does.
  useEffect(() => {
    if (count > maxN) setCount(maxN);
  }, [maxN]);
  useEffect(() => {
    if (!video || !videoModel || (video.models ?? []).some((m) => m.name === videoModel)) return;
    setVideoModel('');
    setVideoParams({});
  }, [video]);

  /** Does the selected model take this parameter? A provider that
   *  publishes its parameter list is authoritative — offering a field
   *  the model ignores is worse than not offering it, because the
   *  result silently disregards what was set. No list ⇒ show
   *  everything and let the provider decide. */
  const supports = useCallback(
    (field: string) => (caps?.supported ? caps.supported.includes(field) : true),
    [caps],
  );

  const visibleSpecFields = useMemo(
    () => SPEC_FIELDS.filter((f) => supports(f.key)),
    [supports],
  );

  // Land on the surface that exists. Only runs while the answer is
  // still unknown, so it never fights a deliberate switch.
  useEffect(() => {
    if (!video) return;
    const imagesOn = (status?.models?.length ?? 0) > 0;
    if (!imagesOn && video.enabled) setMode('video');
    if (imagesOn && !video.enabled) setMode('image');
  }, [video, status]);

  // Video jobs run for minutes, so the window watches them: it shows
  // progress while they run and refreshes the gallery the moment one
  // lands. Polling stops as soon as nothing is running — an idle
  // Media window should cost nothing.
  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const seenDone = new Set<string>();

    const tick = async (): Promise<void> => {
      try {
        const v = await api.videoStatus();
        if (cancelled) return;
        setVideo(v);
        const jobs = v.jobs ?? [];
        for (const j of jobs) {
          const done = j.status === 'completed' || j.status === 'failed';
          if (done && !seenDone.has(j.id)) {
            seenDone.add(j.id);
            if (j.status === 'completed') setReloadTick((t) => t + 1);
          }
        }
        const busy = jobs.some((j) => j.status === 'queued' || j.status === 'in_progress');
        if (!cancelled) timer = setTimeout(() => void tick(), busy ? 4000 : 20000);
      } catch {
        if (!cancelled) timer = setTimeout(() => void tick(), 20000);
      }
    };
    void tick();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, []);

  // Media made elsewhere — by an agent, or in another window — would
  // otherwise only appear after closing and reopening this one.
  useEffect(() => {
    const onFocus = (): void => setReloadTick((t) => t + 1);
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, []);

  const selectedVideoModel = (video?.models ?? []).find((m) => m.name === (videoModel || video?.models?.[0]?.name));

  const generateVideo = useCallback(async () => {
    if (!prompt.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      const media: NonNullable<GenerateVideoBody['media']> = [];
      for (const [type, files] of Object.entries(videoFiles)) {
        for (const f of files) {
          if (f.size > MAX_VIDEO_INPUT_BYTES) throw new Error(`${f.name} is larger than 200 MB.`);
          media.push({ type, data: await readAsDataUrl(f), filename: f.name });
        }
      }
      await api.generateVideo({
        prompt: prompt.trim(),
        ...(videoModel ? { model: videoModel } : {}),
        ...(seconds.trim() ? { seconds: Number(seconds.trim()) } : {}),
        ...(videoSpecs.aspect_ratio ? { aspect_ratio: videoSpecs.aspect_ratio } : {}),
        ...videoParamBody(videoParams, selectedVideoModel?.params),
        ...(media.length > 0 ? { media } : {}),
      });
      setVideoFiles({});
      setPickerReset((n) => n + 1);
      // The job list picks it up on its next tick; nothing to show yet.
      setVideo(await api.videoStatus());
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }, [prompt, busy, videoModel, seconds, videoSpecs, videoFiles, videoParams, selectedVideoModel]);

  const generate = useCallback(async () => {
    if (!prompt.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await api.generateImage({
        prompt: prompt.trim(),
        ...(model ? { model } : {}),
        ...specs,
        ...(count > 1 && maxN > 1 ? { n: count } : {}),
        ...(seed.trim() && supports('seed') ? { seed: Number(seed.trim()) } : {}),
      });
      // Put the new images at the head rather than refetching, so the
      // result is on screen the moment it exists.
      setImages((prev) => [...res.images, ...prev]);
      setTotal((t) => t + res.images.length);
      setTotalBytes((b) => b + res.images.reduce((sum, i) => sum + i.bytes, 0));
      setSelected(res.images[0] ?? null);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }, [prompt, busy, model, specs, count, maxN, seed, supports]);

  const forget = useCallback(async (id: string) => {
    try {
      await api.forgetImage(id);
      setImages((prev) => prev.filter((i) => i.id !== id));
      setTotal((t) => Math.max(0, t - 1));
      setSelected((s) => (s?.id === id ? null : s));
    } catch (err) {
      setError((err as Error).message);
    }
  }, []);

  const reuseSpecs = useCallback((record: ImageRecordDto) => {
    setPrompt(record.prompt);
    setModel(record.modelName);
    const next: Partial<Record<ImageSpecField, string>> = {};
    for (const { key } of SPEC_FIELDS) {
      const v = record.specs[key];
      if (typeof v === 'string') next[key] = v;
    }
    setSpecs(next);
    if (typeof record.specs.seed === 'number') setSeed(String(record.specs.seed));
    promptRef.current?.focus();
  }, []);

  // Only bail out when NEITHER surface exists. Checking images alone
  // hid the entire window — gallery and all — from a video-only
  // install, which is the same mistake the desktop tile made.
  if (status && !status.enabled && video && !video.enabled) {
    return (
      <div style={{ padding: 20, fontSize: 13, color: 'var(--text-1)' }}>
        <AlertTriangle size={14} className="icon-inline" /> Media generation is not
        configured. Add an <code>imageGen</code> or <code>videoGen</code> block with at least
        one model to config.yaml.
      </div>
    );
  }

  return (
    <div style={{ display: 'flex', height: '100%', fontSize: 13, minHeight: 0 }}>
      {/* ── form ────────────────────────────────────────────────── */}
      <div
        style={{
          width: 288,
          flex: 'none',
          borderRight: '1px solid var(--line)',
          padding: 12,
          overflowY: 'auto',
          display: 'flex',
          flexDirection: 'column',
          gap: 10,
        }}
      >
        {/* Image and video are separate surfaces with almost no
            overlapping parameters, so the form switches wholesale
            rather than showing a union of fields half of which do
            nothing. The switch only appears when video is configured. */}
        {video?.enabled && (
          <div data-testid="media-mode-switch" style={{ display: 'flex', gap: 6 }}>
            {(['image', 'video'] as const).map((m) => (
              <button
                key={m}
                type="button"
                onClick={() => setMode(m)}
                style={{
                  ...smallBtnStyle,
                  flex: 1,
                  borderColor: mode === m ? 'var(--accent)' : 'var(--line-2)',
                  color: mode === m ? 'var(--accent)' : 'var(--text-2)',
                }}
              >
                {m === 'image' ? (
                  <><ImageIcon size={11} /> Image</>
                ) : (
                  <><Film size={11} /> Video</>
                )}
              </button>
            ))}
          </div>
        )}

        {mode === 'image' && models.length === 0 && (
          <div style={{ color: 'var(--text-2)', fontSize: 12, lineHeight: 1.45 }}>
            <AlertTriangle size={14} className="icon-inline" /> No image models configured —
            set <code>imageGen</code> in config.yaml. The gallery below still shows everything
            that exists.
          </div>
        )}

        <label style={labelStyle}>
          Model
          {mode === 'video' ? (
            <select
              value={videoModel}
              onChange={(e) => {
                setVideoModel(e.target.value);
                setVideoFiles({});
                setVideoParams({});
                setPickerReset((n) => n + 1);
              }}
              style={inputStyle}
            >
              {(video?.models ?? []).map((m) => (
                <option key={m.name} value={m.name}>
                  {m.label}
                </option>
              ))}
            </select>
          ) : (
            <select
              value={model ?? ''}
              onChange={(e) => setModel(e.target.value)}
              style={inputStyle}
            >
              {models.map((m) => (
                <option key={m.name} value={m.name}>
                  {m.label}
                </option>
              ))}
            </select>
          )}
        </label>

        <label style={labelStyle}>
          Prompt
          <textarea
            ref={promptRef}
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === 'Enter')
                void (mode === 'video' ? generateVideo() : generate());
            }}
            rows={4}
            placeholder="What should the image show?"
            style={{ ...inputStyle, resize: 'vertical', fontFamily: 'inherit', lineHeight: 1.45 }}
          />
        </label>

        {mode === 'video' && (
          <>
            <label style={labelStyle}>
              Seconds
              <input
                value={seconds}
                onChange={(e) => setSeconds(e.target.value)}
                placeholder="model default"
                style={inputStyle}
              />
            </label>
            <label style={labelStyle}>
              Aspect ratio
              <select
                value={videoSpecs.aspect_ratio ?? ''}
                onChange={(e) =>
                  setVideoSpecs((v) => ({ ...v, aspect_ratio: e.target.value || undefined }))
                }
                style={inputStyle}
              >
                <option value="">— model default —</option>
                {['16:9', '9:16', '1:1'].map((r) => (
                  <option key={r} value={r}>{r}</option>
                ))}
              </select>
            </label>
            <VideoParamInputs
              params={selectedVideoModel?.params}
              values={videoParams}
              onChange={(name, value) => setVideoParams((v) => ({ ...v, [name]: value }))}
            />
            <VideoMediaInputs
              key={pickerReset}
              media={selectedVideoModel?.media}
              files={videoFiles}
              onChange={(type, files) => setVideoFiles((v) => ({ ...v, [type]: files }))}
            />
            <div style={{ color: 'var(--text-3)', fontSize: 11, lineHeight: 1.4 }}>
              A render takes minutes. This starts it and returns — the gallery updates by itself
              when it lands.
            </div>
          </>
        )}
        {mode === 'image' && visibleSpecFields.map(({ key, label, placeholder }) => {
          const allowed = caps?.values[key];
          return (
            <label key={key} style={labelStyle}>
              {label}
              {allowed && allowed.length > 0 ? (
                <select
                  value={specs[key] ?? ''}
                  onChange={(e) => setSpecs((s) => ({ ...s, [key]: e.target.value }))}
                  style={inputStyle}
                >
                  <option value="">— model default —</option>
                  {allowed.map((v) => (
                    <option key={v} value={v}>
                      {v}
                    </option>
                  ))}
                </select>
              ) : (
                <>
                  <input
                    value={specs[key] ?? ''}
                    onChange={(e) => setSpecs((s) => ({ ...s, [key]: e.target.value }))}
                    placeholder={placeholder}
                    // Suggestions where the model has a sweet spot but
                    // no fixed list — a datalist offers them without
                    // taking away the freedom to type something else.
                    list={caps?.recommended?.[key] ? `img-rec-${key}` : undefined}
                    style={inputStyle}
                  />
                  {caps?.recommended?.[key] && (
                    <datalist id={`img-rec-${key}`}>
                      {caps.recommended[key]!.map((v) => (
                        <option key={v} value={v} />
                      ))}
                    </datalist>
                  )}
                </>
              )}
            </label>
          );
        })}

        {/* Count is pointless at a ceiling of one, and seed only exists
            on models that accept it — grok-imagine takes neither. */}
        {(maxN > 1 || supports('seed')) && (
          <div style={{ display: 'flex', gap: 8 }}>
            {maxN > 1 && (
              <label style={{ ...labelStyle, flex: 1 }}>
                Count
                <input
                  type="number"
                  min={1}
                  max={maxN}
                  value={count}
                  onChange={(e) =>
                    setCount(Math.max(1, Math.min(maxN, Number(e.target.value) || 1)))
                  }
                  style={inputStyle}
                />
              </label>
            )}
            {supports('seed') && (
              <label style={{ ...labelStyle, flex: 1 }}>
                Seed
                <input
                  value={seed}
                  onChange={(e) => setSeed(e.target.value.replace(/[^0-9]/g, ''))}
                  placeholder="random"
                  style={inputStyle}
                />
                <span style={hintStyle}>
                  Same prompt and seed reproduce the same image.
                </span>
              </label>
            )}
          </div>
        )}


        {/* Where the file will be. One place, one path (2026-09-10):
            the "Also save to" field is gone, so this line is the only
            thing that still has to say it. */}
        <span style={hintStyle}>
          Every image is kept in {status?.outputDir ?? 'the images folder'}, and nowhere else.
        </span>

        <button
          type="button"
          disabled={
            busy ||
            !prompt.trim() ||
            (mode === 'image' ? models.length === 0 : !(video?.models?.length ?? 0))
          }
          onClick={() => void (mode === 'video' ? generateVideo() : generate())}
          style={{
            marginTop: 2,
            padding: '9px 12px',
            borderRadius: 6,
            border: '1px solid var(--accent-dim)',
            background: busy || !prompt.trim() ? 'var(--bg-3)' : 'var(--accent-glow)',
            color: busy || !prompt.trim() ? 'var(--text-2)' : 'var(--text-0)',
            cursor: busy || !prompt.trim() ? 'default' : 'pointer',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 7,
            fontSize: 13,
          }}
        >
          {busy ? (
            <>
              <Loader2 size={14} className="somora-spin" /> Generating…
            </>
          ) : (
            <>
              <Wand2 size={14} /> {mode === 'video' ? 'Start render' : 'Generate'}
            </>
          )}
        </button>

        {caps?.source === 'unknown' && (
          <span style={hintStyle}>
            Could not read this model's parameter list — fields accept any value and the provider
            decides.
          </span>
        )}

        {error && (
          <div
            style={{
              color: 'var(--danger)',
              border: '1px solid var(--danger)',
              borderRadius: 6,
              padding: '8px 10px',
              whiteSpace: 'pre-wrap',
              lineHeight: 1.45,
            }}
          >
            {error}
          </div>
        )}
      </div>

      {/* ── running renders ─────────────────────────────────────
          A video takes minutes and nobody waits for it, so the window
          says what is cooking instead of looking idle. */}
      {(video?.jobs ?? []).some((j) => j.status === 'queued' || j.status === 'in_progress') && (
        <div
          style={{
            position: 'absolute',
            left: 12,
            right: 12,
            bottom: 10,
            zIndex: 2,
            display: 'flex',
            flexDirection: 'column',
            gap: 4,
          }}
        >
          {(video?.jobs ?? [])
            .filter((j) => j.status === 'queued' || j.status === 'in_progress')
            .slice(0, 4)
            .map((j) => (
              <div
                key={j.id}
                title={j.prompt}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 7,
                  fontSize: 11,
                  color: 'var(--text-2)',
                  background: 'var(--bg-2)',
                  border: '1px solid var(--line-2)',
                  borderRadius: 5,
                  padding: '4px 8px',
                }}
              >
                <Loader2 size={11} className="somora-spin" />
                <span style={{ flex: 'none' }}>{j.modelName}</span>
                <span
                  style={{
                    flex: 1,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {j.prompt}
                </span>
                <span style={{ flex: 'none' }}>
                  {j.status === 'queued'
                    ? j.queuePosition !== undefined
                      ? `queued · ${j.queuePosition} ahead`
                      : 'queued'
                    : `${j.progress ?? 0}%`}
                </span>
              </div>
            ))}
        </div>
      )}

      {/* ── gallery ─────────────────────────────────────────────── */}
      <div style={{ flex: 1, display: 'flex', flexDirection: 'column', minWidth: 0 }}>
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            padding: '8px 12px',
            borderBottom: '1px solid var(--line)',
            flex: 'none',
          }}
        >
          <Search size={13} style={{ color: 'var(--text-2)', flex: 'none' }} />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search prompts…"
            style={{ ...inputStyle, flex: 1, marginTop: 0 }}
          />
          {/* One switch for both media, because "show me what I made"
              is one question. Hidden when video isn't configured: with
              only images around, a filter with two dead options is
              worse than none — the same rule the tool list follows. */}
          {video?.enabled &&
            (['all', 'image', 'video'] as const).map((k) => (
            <button
              key={k}
              type="button"
              onClick={() => setKindFilter(k)}
              style={{
                ...smallBtnStyle,
                flex: 'none',
                borderColor: kindFilter === k ? 'var(--accent)' : 'var(--line-2)',
                color: kindFilter === k ? 'var(--accent)' : 'var(--text-2)',
              }}
            >
              {k === 'all' ? 'All' : k === 'image' ? 'Images' : 'Video'}
              </button>
            ))}
          {/* Media made by an agent lands while this window is open;
              without this you had to close and reopen it to see it. */}
          <button
            type="button"
            onClick={() => setReloadTick((t) => t + 1)}
            title="Reload the gallery"
            style={{ ...smallBtnStyle, flex: 'none' }}
          >
            <RefreshCw size={11} />
          </button>
          <span style={{ color: 'var(--text-2)', fontSize: 11, flex: 'none' }}>
            {images.length < total ? `${images.length} of ${total}` : total} item{total === 1 ? '' : 's'} · {formatBytes(totalBytes)}
          </span>
        </div>

        <div
          style={{ flex: 1, overflowY: 'auto', padding: 12, minHeight: 0 }}
          onScroll={(e) => {
            const el = e.currentTarget;
            if (el.scrollHeight - el.scrollTop - el.clientHeight < 400) void loadMore();
          }}
        >
          {images.length === 0 ? (
            <div style={{ color: 'var(--text-2)', textAlign: 'center', paddingTop: 40 }}>
              <ImageIcon size={20} style={{ opacity: 0.5 }} />
              <div style={{ marginTop: 8 }}>
                {query ? 'Nothing matches that search.' : 'No images yet.'}
              </div>
            </div>
          ) : (
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fill, minmax(150px, 1fr))',
                gap: 10,
              }}
            >
              {images.map((img) => (
                <button
                  key={img.id}
                  type="button"
                  onClick={() => setSelected(img)}
                  title={img.prompt}
                  style={{
                    padding: 0,
                    border:
                      selected?.id === img.id
                        ? '1px solid var(--accent)'
                        : '1px solid var(--line)',
                    borderRadius: 6,
                    overflow: 'hidden',
                    background: 'var(--bg-2)',
                    cursor: 'pointer',
                    textAlign: 'left',
                    display: 'flex',
                    flexDirection: 'column',
                  }}
                >
                  <div style={{ position: 'relative' }}>
                    {/* A video tile shows its still. Without one it falls
                        back to the video's own first frame — metadata
                        and one frame, not the whole render. */}
                    <MediaTileStill
                      id={img.id}
                      video={img.kind === 'video'}
                      alt={img.prompt}
                    />
                    {img.kind === 'video' && (
                      <span
                        style={{
                          position: 'absolute',
                          right: 5,
                          bottom: 5,
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 3,
                          padding: '1px 5px',
                          borderRadius: 3,
                          background: 'rgba(0,0,0,0.62)',
                          color: '#fff',
                          fontSize: 10,
                        }}
                      >
                        <Film size={10} />
                        {img.durationSec !== undefined ? `${img.durationSec.toFixed(1)}s` : 'video'}
                      </span>
                    )}
                  </div>
                  <span
                    style={{
                      padding: '6px 7px',
                      fontSize: 11,
                      color: 'var(--text-1)',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {img.prompt}
                  </span>
                </button>
              ))}
            </div>
          )}
          {images.length > 0 && images.length < total && (
            <div style={{ display: 'flex', justifyContent: 'center', padding: '14px 0 4px' }}>
              <button type="button" onClick={() => void loadMore()} disabled={loadingMore} style={smallBtnStyle}>
                {loadingMore ? 'Loading…' : `Load more (${images.length} of ${total})`}
              </button>
            </div>
          )}
        </div>

        {selected && (
          <div
            style={{
              flex: 'none',
              borderTop: '1px solid var(--line)',
              padding: 12,
              display: 'flex',
              gap: 12,
              maxHeight: 220,
              background: 'var(--bg-1)',
            }}
          >
            {/* Clicking opens the same FileView window an agent's link
                would — one viewer for images wherever the path came
                from, rather than a second half-built one in here. */}
            {selected.kind === 'video' ? (
              // A click on the <video> itself is play/pause, so the
              // "open large" affordance the image gets via its cursor
              // lives on a button in the corner here — same viewer,
              // same target as the image (2026-08-31, the operator).
              <div style={{ position: 'relative', flex: 'none' }}>
                <video
                  controls
                  preload="metadata"
                  poster={`/media/${selected.id}/thumb`}
                  src={`/media/${selected.id}/file`}
                  style={{
                    maxHeight: 196,
                    maxWidth: 320,
                    borderRadius: 4,
                    border: '1px solid var(--line)',
                    display: 'block',
                    background: '#000',
                  }}
                />
                {openFileView && (
                  <button
                    type="button"
                    data-testid="media-video-open-viewer"
                    onClick={() => openFileView(selected.path)}
                    title="Open in the file viewer"
                    aria-label="Open video in the file viewer"
                    style={{
                      position: 'absolute',
                      top: 6,
                      right: 6,
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 4,
                      padding: '3px 7px',
                      border: '1px solid rgba(255,255,255,0.25)',
                      borderRadius: 4,
                      background: 'rgba(0,0,0,0.62)',
                      color: '#fff',
                      fontSize: 11,
                      fontFamily: 'inherit',
                      cursor: 'zoom-in',
                    }}
                  >
                    <ZoomIn size={12} /> open
                  </button>
                )}
              </div>
            ) : (
            <img
              src={`/media/${selected.id}/file`}
              alt={selected.prompt}
              onClick={() => openFileView?.(selected.path)}
              title={openFileView ? 'Open in the file viewer' : selected.path}
              style={{
                maxHeight: 196,
                maxWidth: 260,
                objectFit: 'contain',
                borderRadius: 4,
                border: '1px solid var(--line)',
                flex: 'none',
                cursor: openFileView ? 'zoom-in' : 'default',
              }}
            />
            )}
            <div style={{ minWidth: 0, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 5 }}>
              <div style={{ color: 'var(--text-0)', lineHeight: 1.45 }}>{selected.prompt}</div>
              <div style={{ color: 'var(--text-2)', fontSize: 11 }}>
                {selected.modelId} · {specSummary(selected.specs)}
              </div>
              <div style={{ color: 'var(--text-2)', fontSize: 11 }}>
                {formatWhen(selected.createdAt)} · {formatBytes(selected.bytes)}
                {formatCost(selected.costUsd) ? ` · ${formatCost(selected.costUsd)}` : ''}
                {selected.agent ? ` · by ${selected.agent}` : ''}
              </div>
              {/* The absolute path is what a user pastes into a prompt
                  ("use <path> as reference") or a script, so it gets its
                  own copy button. Keyed on the record so the "Copied"
                  state does not carry over to the next selection. */}
              <PathRow key={`p-${selected.id}`} path={selected.path} testId="media-copy-path" />
              {/* One image, one path (2026-09-10). Older records may still
                  carry a second location from when image_generate could
                  hardlink one; showing it made the same picture look like
                  two files in two folders. The files on disk are left
                  alone, they are simply not a second home any more. */}
              <div style={{ display: 'flex', gap: 7, marginTop: 3, flexWrap: 'wrap' }}>
                <button type="button" onClick={() => reuseSpecs(selected)} style={smallBtnStyle}>
                  Use these settings
                </button>
                <a
                  href={`/media/${selected.id}/file?download=1`}
                  download={selected.filename}
                  // An <a> drags by default, and a pixel of movement
                  // between mousedown and mouseup swallows the click —
                  // easy to hit inside a window you drag around.
                  draggable={false}
                  style={{ ...smallBtnStyle, textDecoration: 'none' }}
                  title="Save this image"
                >
                  <Download size={11} /> Download
                </a>
                <button
                  type="button"
                  onClick={() => void forget(selected.id)}
                  style={smallBtnStyle}
                  title="Removes it from the gallery. The file on disk stays."
                >
                  <Trash2 size={11} /> Remove from gallery
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

// One path line in the detail view: selectable monospace text plus a
// small copy button. The text stays selectable on purpose — when the
// clipboard is unavailable the button selects it instead, and the
// label tells the user to press Ctrl+C.
function PathRow({
  path,
  prefix,
  dim,
  testId,
}: {
  path: string;
  prefix?: string;
  dim?: boolean;
  testId?: string;
}) {
  const codeRef = useRef<HTMLElement | null>(null);
  const [outcome, setOutcome] = useState<CopyOutcome | null>(null);

  useEffect(() => {
    if (outcome !== 'copied') return;
    const t = setTimeout(() => setOutcome(null), 1500);
    return () => clearTimeout(t);
  }, [outcome]);

  const label =
    outcome === 'copied' ? 'Copied' : outcome === 'selected' ? 'Select and copy' : 'Copy path';

  return (
    <div style={{ display: 'flex', alignItems: 'flex-start', gap: 6, minWidth: 0 }}>
      {/* The prefix lives outside the <code> so the selection fallback
          grabs the bare path and nothing else. */}
      {prefix && (
        <span style={{ fontSize: 10.5, color: 'var(--text-3)', flex: 'none', lineHeight: 1.4 }}>
          {prefix}
        </span>
      )}
      <code
        ref={codeRef}
        style={{
          fontSize: 10.5,
          color: dim ? 'var(--text-3)' : 'var(--text-2)',
          wordBreak: 'break-all',
          lineHeight: 1.4,
          userSelect: 'text',
          WebkitUserSelect: 'text',
          cursor: 'text',
          flex: 1,
          minWidth: 0,
        }}
        title={path}
      >
        {path}
      </code>
      <button
        type="button"
        data-testid={testId}
        onClick={() => {
          void copyTextOrSelect(path, codeRef.current).then(setOutcome);
        }}
        style={{
          ...smallBtnStyle,
          padding: '1px 6px',
          fontSize: 10.5,
          flex: 'none',
          color: outcome === 'copied' ? 'var(--ok)' : smallBtnStyle.color,
        }}
        title={
          outcome === 'selected'
            ? 'Clipboard unavailable — the path is selected, press Ctrl+C'
            : 'Copy the absolute path'
        }
        aria-label={`${label}: ${path}`}
      >
        {outcome === 'copied' ? <Check size={11} /> : <Copy size={11} />} {label}
      </button>
    </div>
  );
}

const MAX_VIDEO_INPUT_BYTES = 200 * 1024 * 1024;

/** Labels for the media types a video model can take. Keyframes are not
 *  offered here: each needs a time, which agents give per file. */
const MEDIA_LABELS: Record<string, string> = {
  first_frame: 'Opening frame',
  last_frame: 'Closing frame',
  reference_image: 'Reference images',
  reference_video: 'Reference videos',
  input_video: 'Input video',
  character_image: 'Character image',
  reference_audio: 'Reference audio',
};

function readAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(new Error(`could not read ${file.name}`));
    r.readAsDataURL(file);
  });
}

/** One file picker per input the chosen video model takes. Exported for
 *  media-render.test.mts. */
const tileStillStyle: React.CSSProperties = {
  width: '100%',
  aspectRatio: '1 / 1',
  objectFit: 'cover',
  display: 'block',
  background: 'var(--bg-3)',
};

/** A gallery tile's picture. */
export function MediaTileStill({ id, video, alt }: { id: string; video: boolean; alt: string }) {
  const [noStill, setNoStill] = useState(false);
  if (video && noStill) {
    return <video src={`/media/${id}/file#t=0.1`} preload="metadata" muted playsInline style={tileStillStyle} />;
  }
  return (
    <img
      src={video ? `/media/${id}/thumb` : `/media/${id}/file`}
      alt={alt}
      loading="lazy"
      onError={video ? () => setNoStill(true) : undefined}
      style={tileStillStyle}
    />
  );
}

/** Parameters with a control of their own above, or that are not
 *  request fields (a reference-image count). */
const PARAMS_WITH_OWN_CONTROL = new Set(['seconds', 'aspect_ratio', 'input_references', 'n']);

/** The fields somora names itself, sent at the top level with their
 *  type; everything else goes to the provider untouched in `extra`. */
const NAMED_BOOLEAN = new Set(['audio', 'quality']);
const NAMED_NUMBER = new Set(['seed', 'seconds']);
const NAMED_STRING = new Set(['size', 'aspect_ratio']);

/** The chosen parameter values as request fields. An empty choice means
 *  "the model's default" and is not sent. */
export function videoParamBody(
  values: Record<string, string>,
  params: Record<string, ModelParamInfo> | undefined,
): Pick<GenerateVideoBody, 'extra'> & Record<string, unknown> {
  const top: Record<string, unknown> = {};
  const extra: Record<string, unknown> = {};
  for (const [name, raw] of Object.entries(values)) {
    if (raw === '' || !params?.[name]) continue;
    const info = params[name]!;
    if (NAMED_BOOLEAN.has(name)) top[name] = raw === 'true';
    else if (NAMED_NUMBER.has(name)) top[name] = Number(raw);
    else if (NAMED_STRING.has(name)) top[name] = raw;
    else extra[name] = info.type === 'range' && raw.trim() !== '' && Number.isFinite(Number(raw)) ? Number(raw) : raw;
  }
  return { ...top, ...(Object.keys(extra).length > 0 ? { extra } : {}) };
}

/** A control per parameter the model's provider describes: a list for
 *  `enum`, a number field for `range`, a text field otherwise. Nothing
 *  here knows any particular parameter — the catalog says what exists. */
export function VideoParamInputs({
  params,
  values,
  onChange,
}: {
  params: Record<string, ModelParamInfo> | undefined;
  values: Record<string, string>;
  onChange: (name: string, value: string) => void;
}) {
  const entries = Object.entries(params ?? {}).filter(([name]) => !PARAMS_WITH_OWN_CONTROL.has(name));
  if (entries.length === 0) return null;
  return (
    <>
      {entries.map(([name, info]) => {
        const def = info.default !== undefined ? ` (${String(info.default)})` : '';
        const value = values[name] ?? '';
        return (
          <label key={name} style={labelStyle} data-testid={`video-param-${name}`}>
            {name.replace(/_/g, ' ')}
            {info.type === 'enum' && info.values && info.values.length > 0 ? (
              <select value={value} onChange={(e) => onChange(name, e.target.value)} style={inputStyle}>
                <option value="">— model default{def} —</option>
                {info.values.map((v) => (
                  <option key={v} value={v}>{v}</option>
                ))}
              </select>
            ) : (
              <input
                type={info.type === 'range' ? 'number' : 'text'}
                {...(info.type === 'range' && info.min !== undefined ? { min: info.min } : {})}
                {...(info.type === 'range' && info.max !== undefined ? { max: info.max } : {})}
                value={value}
                onChange={(e) => onChange(name, e.target.value)}
                placeholder={`model default${def}`}
                style={inputStyle}
              />
            )}
            {info.note && <span style={hintStyle}>{info.note}</span>}
          </label>
        );
      })}
    </>
  );
}

export function VideoMediaInputs({
  media,
  files,
  onChange,
}: {
  media: Record<string, VideoMediaSummary> | undefined;
  files: Record<string, File[]>;
  onChange: (type: string, files: File[]) => void;
}) {
  const entries = Object.entries(media ?? {}).filter(([type]) => type in MEDIA_LABELS);
  if (entries.length === 0) return null;
  return (
    <>
      {entries.map(([type, m]) => {
        const many = m.max === undefined || m.max > 1;
        const picked = files[type] ?? [];
        return (
          <label key={type} style={labelStyle} data-testid={`video-media-${type}`}>
            <span>
              {MEDIA_LABELS[type]}
              {m.min ? ' (needed)' : ''}
              {many && m.max !== undefined ? ` · up to ${m.max}` : ''}
              {m.max_seconds !== undefined ? ` · up to ${m.max_seconds} s` : ''}
            </span>
            <input
              type="file"
              accept={`${m.kind}/*`}
              multiple={many}
              onChange={(e) => onChange(type, Array.from(e.target.files ?? []))}
              style={{ ...inputStyle, padding: '4px 6px' }}
            />
            {picked.length > 0 && (
              <span style={{ color: 'var(--text-3)' }}>{picked.map((f) => f.name).join(', ')}</span>
            )}
          </label>
        );
      })}
    </>
  );
}

const labelStyle: React.CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 4,
  fontSize: 11,
  color: 'var(--text-2)',
};

const inputStyle: React.CSSProperties = {
  background: 'var(--bg-2)',
  border: '1px solid var(--line)',
  borderRadius: 5,
  color: 'var(--text-0)',
  padding: '6px 8px',
  fontSize: 12.5,
  outline: 'none',
};

const hintStyle: React.CSSProperties = {
  fontSize: 10.5,
  color: 'var(--text-3)',
  lineHeight: 1.4,
};

const smallBtnStyle: React.CSSProperties = {
  background: 'var(--bg-3)',
  border: '1px solid var(--line-2)',
  borderRadius: 5,
  color: 'var(--text-1)',
  padding: '4px 8px',
  fontSize: 11,
  cursor: 'pointer',
  // A button is inline-block by default, so an icon followed by a label
  // is just two inline items — and in a narrow panel the label wraps
  // under the icon. Laying the button out as a row keeps them side by
  // side and lets the button keep its natural width.
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  gap: 4,
  whiteSpace: 'nowrap',
};
