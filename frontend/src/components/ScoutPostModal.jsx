import { Fragment, useEffect, useState } from 'react';
import axios from 'axios';
import { Loader2, Send } from 'lucide-react';
import Modal from './ui/Modal';
import Button from './ui/Button';
import { useT } from '../i18n';

const FIELD = 'w-full bg-hall border border-line rounded-lg px-3 py-2 text-bone focus:outline-none focus:border-brass';

// ── POST A SCOUTING REPORT TO DISCORD ───────────────────────────────────────
// One enemy guild's report from the Feuds page, posted as text so people can
// copy a name into the game: Interests and Feuds as tables in code blocks,
// then the guild notes and meta items. Opened from the Feuds page (`guildId`)
// or from a signup with an opponent (`signupId`, which adds the event's name
// and start time, and finds the guild on the Feuds page by name).
//
// The server builds the messages (backend/scouting.js), for the preview and
// again when posting, so what's shown here is what posts. A long roster is
// more than one message.
export default function ScoutPostModal({ guild, guildId = null, signupId = null, onClose, onPosted }) {
  const { t } = useT();
  const [channels, setChannels] = useState([]);
  const [channelId, setChannelId] = useState('');
  const [note, setNote] = useState('');
  const [messages, setMessages] = useState(null);
  const [loadError, setLoadError] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  // Which guild the request is about, the same for both calls.
  const which = signupId ? { signup_id: signupId } : guildId ? { guild_id: guildId } : { guild };

  useEffect(() => {
    axios.get('/api/admin/scouting/channels')
      .then((res) => {
        const list = res.data.channels || [];
        setChannels(list);
        // Starts on the Scouting channel from Guild Settings (else the
        // calendar's); picking another here only changes this one post.
        const preferred = res.data.default_channel_id;
        setChannelId(list.some((c) => c.id === preferred) ? preferred : list[0]?.id || '');
      })
      .catch(() => setError(t('cal.channelsFailed')));
  }, []);

  // The preview, fetched on opening and again shortly after the note changes,
  // since the note is part of the first message.
  useEffect(() => {
    let live = true;
    const timer = setTimeout(() => {
      axios.get('/api/admin/scouting/preview', { params: { ...which, note } })
        .then((res) => { if (live) { setMessages(res.data.messages || []); setLoadError(''); } })
        .catch((err) => { if (live) setLoadError(err.response?.data?.error || t('scout.loadFailed')); });
    }, messages ? 400 : 0);
    return () => { live = false; clearTimeout(timer); };
  }, [guild, guildId, signupId, note]);

  const submit = async (e) => {
    e.preventDefault();
    if (!channelId) { setError(t('cal.needChannel')); return; }
    if (!messages) return;
    setSaving(true); setError('');
    try {
      const res = await axios.post('/api/admin/scouting/post', { ...which, channel_id: channelId, note });
      const ch = channels.find((c) => c.id === channelId);
      onPosted(t(ch ? 'scout.postedTo' : 'scout.posted', { guild: res.data.enemy || guild, channel: ch?.name }));
    } catch (err) {
      setError(err.response?.data?.error || t('cal.postFailed'));
      setSaving(false);
    }
  };

  return (
    <Modal onClose={onClose} maxWidth="max-w-3xl" scrollable>
      <form onSubmit={submit} className="space-y-4">
        <div>
          <div className="eyebrow text-brass text-[11px] mb-2">{t('scout.eyebrow')}</div>
          <h2 className="font-display text-xl text-bone tracking-[0.06em]">{guild}</h2>
          <p className="text-ash text-sm mt-1">{t('scout.explain')}</p>
        </div>

        <div className="rounded-lg border border-line bg-hall">
          {messages ? (
            <>
              {messages.length > 1 && (
                <p className="px-4 pt-3 text-xs text-ash">{t('scout.messages', { n: messages.length })}</p>
              )}
              {messages.map((m, i) => (
                <div key={i} className={`px-4 py-3 ${i ? 'border-t border-line' : ''}`}>
                  <DiscordText text={m} />
                </div>
              ))}
            </>
          ) : loadError ? (
            <p className="px-4 py-8 text-center text-sm text-oxblood">{loadError}</p>
          ) : (
            <p className="px-4 py-8 text-center text-sm text-ash flex items-center justify-center gap-2">
              <Loader2 className="w-4 h-4 animate-spin" /> {t('scout.loading')}
            </p>
          )}
          {messages && loadError && <p className="px-4 pb-3 text-sm text-oxblood">{loadError}</p>}
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <label className="eyebrow text-[10px] text-ash block mb-2">{t('cal.channel')}</label>
            <select value={channelId} onChange={(e) => setChannelId(e.target.value)} className={FIELD}>
              {channels.length === 0 && <option value="">—</option>}
              {channels.map((c) => <option key={c.id} value={c.id}>#{c.name}</option>)}
            </select>
          </div>
          <div>
            <label className="eyebrow text-[10px] text-ash block mb-2">{t('cal.messageOptional')}</label>
            <textarea value={note} onChange={(e) => setNote(e.target.value)} rows={2}
              placeholder={t('scout.notePlaceholder')} className={FIELD} />
          </div>
        </div>

        {error && <div className="text-sm text-oxblood">{error}</div>}

        <div className="flex justify-end gap-2 pt-2">
          <Button type="button" variant="neutral" size="sm" onClick={onClose}>{t('common.cancel')}</Button>
          <Button type="submit" size="sm" disabled={saving || !channelId || !messages}>
            {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />} {t('cal.post')}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

// ── THE PREVIEW ─────────────────────────────────────────────────────────────
// Just enough of Discord's markdown to show the post as it will look: code
// blocks, **bold**, -# small lines, <links>, <t:…> timestamps and \ escapes.

const unescape = (s) => s.replace(/\\(.)/g, '$1');

function timestamp(unix, style) {
  const when = new Date(unix * 1000);
  if (style === 'F') return when.toLocaleString(undefined, { dateStyle: 'full', timeStyle: 'short' });
  const mins = Math.round((when.getTime() - Date.now()) / 60_000);
  const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
  if (Math.abs(mins) < 60) return rtf.format(mins, 'minute');
  if (Math.abs(mins) < 48 * 60) return rtf.format(Math.round(mins / 60), 'hour');
  return rtf.format(Math.round(mins / 1440), 'day');
}

function Inline({ text }) {
  return text.split(/(\*\*(?:\\.|[^*\\])+\*\*|<t:\d+:[FR]>|<https?:[^>\s]+>)/).map((part, i) => {
    if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
      return <strong key={i} className="text-bone">{unescape(part.slice(2, -2))}</strong>;
    }
    const ts = part.match(/^<t:(\d+):([FR])>$/);
    if (ts) return <span key={i} className="rounded bg-white/10 px-1">{timestamp(Number(ts[1]), ts[2])}</span>;
    if (/^<https?:/.test(part)) return <span key={i} className="text-sky-400 break-all">{part.slice(1, -1)}</span>;
    return <Fragment key={i}>{unescape(part)}</Fragment>;
  });
}

function DiscordText({ text }) {
  return (
    <div className="text-sm text-bone/90 leading-relaxed">
      {text.split(/```\n?/).map((chunk, i) => (i % 2 ? (
        <pre key={i} className="my-1 overflow-x-auto rounded border border-line bg-black/30 px-3 py-2 font-mono text-[12.5px] leading-snug text-bone/90">
          {chunk.replace(/\n$/, '')}
        </pre>
      ) : (
        chunk.replace(/^\n|\n$/g, '').split('\n').filter((line, j, all) => line || all.length > 1).map((line, j) => (
          line.startsWith('-# ')
            ? <div key={`${i}-${j}`} className="text-xs text-ash"><Inline text={line.slice(3)} /></div>
            : <div key={`${i}-${j}`} className="min-h-[1em] break-words"><Inline text={line} /></div>
        ))
      )))}
    </div>
  );
}
