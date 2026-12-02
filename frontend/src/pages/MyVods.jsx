// frontend/src/pages/MyVods.jsx — the nights a member owes a VOD for, and the
// links they've sent.
//
// A night needs VODs when officers say so (by event type, or for that one
// night); everyone attendance counted owes one, unless an LOA covered them.
// The member pastes a link to wherever the recording lives — nothing is
// uploaded. The same link can come in from the bot's DM or /vod; this page
// shows it whichever way it arrived, and changing it here replaces it.
import { useState, useEffect, useCallback } from 'react';
import axios from 'axios';
import { Clapperboard, ExternalLink, Loader2 } from 'lucide-react';
import { PageShell } from '../components/ui/PageShell';
import EventsNav from '../components/EventsNav';
import Button from '../components/ui/Button';
import EmptyState from '../components/ui/EmptyState';
import ErrorState from '../components/ui/ErrorState';
import Toast from '../components/ui/Toast';
import { useFlash } from '../components/ui/useFlash';
import { useT } from '../i18n';
import { categoryOf } from '../eventCategories';
import { fmtDatetime, fmtGuildDay } from '../timeUtils';

const INPUT = 'w-full bg-hall border border-line rounded-lg px-3 py-2 text-bone focus:outline-none focus:border-brass';

// The site's two-theme greens and ambers (Parties, Loot), so each pill reads
// in light and dark.
export const STATUS_STYLE = {
  sent: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-400',
  late: 'bg-amber-500/15 text-amber-700 dark:text-amber-400',
  owed: 'bg-panelup text-brassbright',
  missing: 'bg-oxblooddeep/40 text-oxblood',
  excused: 'bg-panelup text-ash',
};

export function StatusPill({ status }) {
  const { t } = useT();
  return (
    <span className={`inline-flex items-center px-2.5 py-1 rounded-full text-xs font-semibold whitespace-nowrap ${STATUS_STYLE[status] || ''}`}>
      {t(`vod.status.${status}`)}
    </span>
  );
}

// A link someone sent, opened in a new tab and never told who sent it here.
export function VodLink({ url, host }) {
  const { t } = useT();
  if (!url) return null;
  return (
    <a href={url} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-brass hover:text-brassbright">
      {t('vod.watchOn', { site: host || t('vod.link') })} <ExternalLink className="w-3.5 h-3.5" aria-hidden="true" />
    </a>
  );
}

function SendForm({ night, onSent, initial = '', submitLabel }) {
  const { t } = useT();
  const [url, setUrl] = useState(initial);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const send = async (e) => {
    e.preventDefault();
    if (!url.trim()) return;
    setSaving(true);
    setError('');
    try {
      const { data } = await axios.post('/api/vods/mine', { event_id: night.id, url: url.trim() });
      onSent(data);
    } catch (err) {
      setError(err.response?.data?.error || t('vod.sendFailed'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <form onSubmit={send} className="flex flex-wrap items-end gap-3">
      <label className="flex-1 min-w-[16rem]">
        <span className="eyebrow text-[10px] text-ash/75 block mb-1.5">{t('vod.linkLabel')}</span>
        <input type="url" required value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://youtu.be/…" className={INPUT} />
      </label>
      <Button type="submit" size="sm" disabled={saving || !url.trim()}>
        {saving && <Loader2 className="w-4 h-4 animate-spin" />} {submitLabel || t('vod.send')}
      </Button>
      {error && <p className="basis-full text-sm text-oxblood">{error}</p>}
    </form>
  );
}

function OpenNight({ night, onSent }) {
  const { t } = useT();
  const cat = categoryOf(night.title, night.category);
  const late = night.status === 'missing';
  return (
    <article className={`panel rounded-lg p-5 ${late ? '' : 'border-brass/40'}`}>
      <div className="flex items-start gap-3 flex-wrap mb-3">
        <span className="w-2.5 h-2.5 rounded-full mt-2 shrink-0" style={{ background: cat.color }} aria-hidden="true" />
        <div className="flex-1 min-w-0">
          <div className="text-bone font-semibold">{night.title}</div>
          <div className="text-xs text-ash">{fmtGuildDay(night.event_date)} · {t('vod.counted')}</div>
        </div>
        <span className={`text-xs font-semibold px-2.5 py-1 rounded-full ${late ? STATUS_STYLE.late : STATUS_STYLE.owed}`}>
          {late ? t('vod.wasDue', { when: fmtDatetime(night.due_at) }) : t('vod.dueBy', { when: fmtDatetime(night.due_at) })}
        </span>
      </div>
      <SendForm night={night} onSent={onSent} />
      {late && <p className="text-xs text-ash mt-2">{t('vod.lateNote')}</p>}
    </article>
  );
}

function EarlierRow({ night, onSent }) {
  const { t } = useT();
  const [editing, setEditing] = useState(false);
  const cat = categoryOf(night.title, night.category);
  return (
    <div className="px-5 py-3.5">
      <div className="flex items-center gap-3 flex-wrap">
        <span className="w-2 h-2 rounded-full shrink-0" style={{ background: cat.color }} aria-hidden="true" />
        <div className="flex-1 min-w-[12rem]">
          <div className="text-bone font-medium">{night.title}</div>
          <div className="text-xs text-ash">
            {fmtGuildDay(night.event_date)}
            {night.submitted_at && <> · {t('vod.sentWhen', { when: fmtDatetime(night.submitted_at) })}</>}
            {night.status === 'excused' && <> · {t('vod.loaOnFile')}</>}
          </div>
        </div>
        {night.url && <VodLink url={night.url} host={night.host} />}
        <StatusPill status={night.status} />
        {night.url && !editing && (
          <Button variant="ghost" size="none" className="text-sm" onClick={() => setEditing(true)}>{t('vod.changeLink')}</Button>
        )}
      </div>
      {editing && (
        <div className="mt-3">
          <SendForm night={night} initial={night.url || ''} submitLabel={t('vod.saveLink')} onSent={(data) => { setEditing(false); onSent(data); }} />
        </div>
      )}
    </div>
  );
}

export default function MyVods() {
  const { t } = useT();
  const [nights, setNights] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [msg, flash] = useFlash();

  const load = useCallback(() => axios.get('/api/vods/mine')
    .then((res) => { setNights(res.data.nights || []); setError(''); })
    .catch((err) => setError(err.response?.data?.error || t('vod.loadFailed')))
    .finally(() => setLoading(false)), [t]);

  useEffect(() => { load(); }, [load]);

  const onSent = (data) => {
    flash(data.status === 'late'
      ? t('vod.savedLate', { title: data.event_title })
      : t(data.changed ? 'vod.changed' : 'vod.saved', { title: data.event_title }));
    load();
  };

  const open = nights.filter((n) => n.status === 'owed' || n.status === 'missing');
  const earlier = nights.filter((n) => n.status !== 'owed' && n.status !== 'missing');

  return (
    <PageShell width="narrow">
      <EventsNav />
      <div className="flex items-center gap-3 mb-2">
        <Clapperboard className="w-6 h-6 text-brass" />
        <h1 className="font-display text-2xl tracking-wide text-bone">{t('vod.title')}</h1>
      </div>
      <p className="text-ash text-sm mb-8">{t('vod.intro')}</p>

      <Toast msg={msg} />

      {loading ? (
        <EmptyState>{t('common.loading')}</EmptyState>
      ) : error && !nights.length ? (
        <ErrorState title={t('vod.unreachable')} message={error} onRetry={() => { setLoading(true); load(); }} />
      ) : !nights.length ? (
        <EmptyState>{t('vod.none')}</EmptyState>
      ) : (
        <>
          {open.length > 0 && (
            <section className="space-y-4 mb-10">
              <div className="eyebrow text-[10px] text-brass">{t('vod.needed', { count: open.length })}</div>
              {open.map((n) => <OpenNight key={n.id} night={n} onSent={onSent} />)}
            </section>
          )}
          {earlier.length > 0 && (
            <section>
              <div className="eyebrow text-[10px] text-brass mb-3">{t('vod.earlier')}</div>
              <div className="panel rounded-lg divide-y divide-line">
                {earlier.map((n) => <EarlierRow key={n.id} night={n} onSent={onSent} />)}
              </div>
            </section>
          )}
          <p className="text-xs text-ash/80 mt-6">{t('vod.privacy')}</p>
        </>
      )}
    </PageShell>
  );
}
