import { useEffect, useState } from 'react';
import axios from 'axios';
import { Loader2, Send } from 'lucide-react';
import Modal from './ui/Modal';
import Button from './ui/Button';
import { useT } from '../i18n';
import { renderScoutingSheet } from '../scoutingSheet';

const FIELD = 'w-full bg-hall border border-line rounded-lg px-3 py-2 text-bone focus:outline-none focus:border-brass';

// ── POST A SCOUTING REPORT TO DISCORD ───────────────────────────────────────
// One enemy guild's report from the Feuds page, posted as a picture of a
// table: Interests and Feuds side by side, the guild notes and meta items
// under Interests. Opened from the Feuds page (`guildId`) or from a signup
// with an opponent (`signupId`, which adds the event's name and start time,
// and finds the guild on the Feuds page by name).
//
// What's in it comes from the server (backend/scouting.js); this window draws
// it (../scoutingSheet.js), shows the picture, and posts exactly that picture.
export default function ScoutPostModal({ guild, guildId = null, signupId = null, onClose, onPosted }) {
  const { t } = useT();
  const [channels, setChannels] = useState([]);
  const [channelId, setChannelId] = useState('');
  const [note, setNote] = useState('');
  const [image, setImage] = useState(null); // { blob, url }
  const [drawError, setDrawError] = useState('');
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

  // Fetch the report and draw it once, on opening.
  useEffect(() => {
    let live = true;
    let url = null;
    axios.get('/api/admin/scouting/sheet', { params: which })
      .then((res) => new Promise((resolve, reject) => {
        renderScoutingSheet(res.data.sheet).toBlob((blob) => (blob ? resolve(blob) : reject(new Error('draw'))), 'image/png');
      }))
      .then((blob) => {
        if (!live) return;
        url = URL.createObjectURL(blob);
        setImage({ blob, url });
      })
      .catch((err) => { if (live) setDrawError(err.response?.data?.error || t('scout.drawFailed')); });
    return () => {
      live = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, [guild, guildId, signupId]);

  const submit = async (e) => {
    e.preventDefault();
    if (!channelId) { setError(t('cal.needChannel')); return; }
    if (!image) return;
    setSaving(true); setError('');
    try {
      const form = new FormData();
      Object.entries(which).forEach(([k, v]) => { if (v) form.append(k, v); });
      form.append('channel_id', channelId);
      form.append('note', note);
      form.append('image', image.blob, 'scouting.png');
      const res = await axios.post('/api/admin/scouting/post', form);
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

        <div className="rounded-lg border border-line bg-hall overflow-hidden">
          {image ? (
            <img src={image.url} alt={t('scout.previewAlt', { guild })} className="block w-full h-auto" />
          ) : drawError ? (
            <p className="px-4 py-8 text-center text-sm text-oxblood">{drawError}</p>
          ) : (
            <p className="px-4 py-8 text-center text-sm text-ash flex items-center justify-center gap-2">
              <Loader2 className="w-4 h-4 animate-spin" /> {t('scout.drawing')}
            </p>
          )}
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
          <Button type="submit" size="sm" disabled={saving || !channelId || !image}>
            {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />} {t('cal.post')}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
