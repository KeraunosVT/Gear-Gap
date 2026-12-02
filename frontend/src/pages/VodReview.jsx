// frontend/src/pages/VodReview.jsx — officers: one night's VODs. Who sent
// one, who's late, who still owes one, who an LOA excused, and which way each
// came in (the site, the DM button, /vod). DM the missing reminds everyone
// still owing one at once; Remind on a row reminds just them.
import { useState, useEffect, useCallback, useMemo } from 'react';
import { Link, useParams } from 'react-router-dom';
import axios from 'axios';
import { ArrowLeft, Loader2, Send } from 'lucide-react';
import { useAuth } from '../auth';
import { PageShell } from '../components/ui/PageShell';
import EventsNav from '../components/EventsNav';
import Button from '../components/ui/Button';
import EmptyState from '../components/ui/EmptyState';
import ErrorState from '../components/ui/ErrorState';
import RestrictedGate from '../components/ui/RestrictedGate';
import Toast from '../components/ui/Toast';
import { useFlash } from '../components/ui/useFlash';
import { useT } from '../i18n';
import { fmtDatetime, fmtGuildDay } from '../timeUtils';
import { StatusPill, VodLink } from './MyVods';

const FILTERS = {
  all: () => true,
  missing: (m) => m.status === 'owed' || m.status === 'missing',
  sent: (m) => m.status === 'sent' || m.status === 'late',
  excused: (m) => m.status === 'excused',
};

const BAR = [
  ['sent', 'bg-emerald-500'],
  ['late', 'bg-amber-400'],
  ['missing', 'bg-oxblood'],
  ['owed', 'bg-brass'],
  ['excused', 'bg-line'],
];

export default function VodReview() {
  const { t } = useT();
  const { id } = useParams();
  const { can } = useAuth();
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [filter, setFilter] = useState('all');
  const [busy, setBusy] = useState(null);
  const [msg, flash] = useFlash();

  const load = useCallback(() => axios.get(`/api/admin/vods/nights/${id}`)
    .then((res) => { setData(res.data); setError(''); })
    .catch((err) => setError(err.response?.data?.error || t('vod.loadFailed'))), [id, t]);

  useEffect(() => { if (can('attendance')) load(); }, [load, can]);

  const members = useMemo(() => (data?.members || []).filter(FILTERS[filter]), [data, filter]);

  if (!can('attendance')) return <RestrictedGate />;

  const remind = async (discordId = null) => {
    setBusy(discordId || 'all');
    try {
      const { data: out } = await axios.post(`/api/admin/vods/nights/${id}/remind`, discordId ? { discord_id: discordId } : {});
      flash(out.count ? t('vod.reminding', { n: out.count }) : t('vod.nobodyToRemind'));
    } catch (err) {
      flash(err.response?.data?.error || t('vod.remindFailed'), false);
    } finally {
      setBusy(null);
    }
  };

  const extend = async () => {
    setBusy('extend');
    try {
      await axios.post(`/api/admin/vods/nights/${id}/extend`, { hours: 24 });
      flash(t('vod.extended'));
      await load();
    } catch (err) {
      flash(err.response?.data?.error || t('vod.saveFailed'), false);
    } finally {
      setBusy(null);
    }
  };

  const back = (
    <Link to="/admin/vods" className="inline-flex items-center gap-1.5 text-sm text-ash hover:text-bone mb-4">
      <ArrowLeft className="w-4 h-4" /> {t('vod.allNights')}
    </Link>
  );

  if (error && !data) {
    return <PageShell><EventsNav />{back}<ErrorState title={t('vod.unreachable')} message={error} onRetry={load} /></PageShell>;
  }
  if (!data) return <PageShell><EventsNav /><EmptyState>{t('common.loading')}</EmptyState></PageShell>;

  const { night } = data;
  const c = night.counts;
  const owing = c.owed + c.missing;
  const total = c.attendees || 1;
  const past = Date.parse(night.due_at) < Date.now();
  const tabs = [
    ['all', c.attendees],
    ['missing', owing],
    ['sent', c.sent + c.late],
    ['excused', c.excused],
  ];

  return (
    <PageShell>
      <EventsNav />
      {back}
      <header className="flex items-end justify-between gap-4 flex-wrap mb-6">
        <div>
          <div className="eyebrow text-[10px] text-brass mb-1">{t('vod.reviewEyebrow')}</div>
          <h1 className="font-display text-2xl tracking-wide text-bone">{night.title}</h1>
          <div className="text-sm text-ash">
            {fmtGuildDay(night.event_date)} · {t(past ? 'vod.wasDueShort' : 'vod.dueShort', { when: fmtDatetime(night.due_at) })}
            {night.deadline_moved && <> · {t('vod.deadlineMoved')}</>}
          </div>
        </div>
        <div className="flex gap-2 flex-wrap">
          <Button variant="secondary" size="sm" onClick={extend} disabled={busy === 'extend'}>{t('vod.extend')}</Button>
          <Button size="sm" onClick={() => remind()} disabled={!night.required || owing === 0 || busy === 'all'}
            icon={busy === 'all' ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}>
            {t('vod.dmMissing', { n: owing })}
          </Button>
        </div>
      </header>

      <Toast msg={msg} />
      {!night.required && <p className="text-sm text-oxblood mb-4">{t('vod.notRequiredNow')}</p>}
      {!data.loa_checked && <p className="text-xs text-oxblood mb-4">{t('vod.loaUnchecked')}</p>}

      <section className="panel rounded-lg p-5 mb-6">
        <div className="flex gap-7 flex-wrap text-sm text-ash mb-3">
          <span><strong className="font-display text-xl text-bone">{c.sent + c.late}</strong> {t('vod.ofSent', { total: c.attendees - c.excused })}</span>
          {c.late > 0 && <span><strong className="font-display text-xl text-amber-700 dark:text-amber-400">{c.late}</strong> {t('vod.ofThemLate')}</span>}
          <span><strong className="font-display text-xl text-oxblood">{owing}</strong> {t('vod.stillOwed')}</span>
          {c.excused > 0 && <span><strong className="font-display text-xl text-ash">{c.excused}</strong> {t('vod.excusedLoa')}</span>}
        </div>
        <div className="flex h-2 rounded-full overflow-hidden bg-line" aria-hidden="true">
          {BAR.map(([key, cls]) => (c[key] ? <div key={key} className={cls} style={{ width: `${(c[key] / total) * 100}%` }} /> : null))}
        </div>
      </section>

      <div className="panel rounded-lg overflow-hidden">
        <div role="tablist" aria-label={t('vod.filter')} className="flex gap-5 px-4 border-b border-line flex-wrap">
          {tabs.map(([key, n]) => (
            <button
              key={key} type="button" role="tab" aria-selected={filter === key} onClick={() => setFilter(key)}
              className={`py-2.5 text-sm border-b-2 transition-colors ${filter === key ? 'border-brass text-bone' : 'border-transparent text-ash hover:text-bone'}`}
            >
              {t(`vod.tab.${key}`, { n })}
            </button>
          ))}
        </div>
        {members.length === 0 ? (
          <EmptyState>{t('vod.nobodyHere')}</EmptyState>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left eyebrow text-[10px] text-ash border-b border-line">
                  <th scope="col" className="px-4 py-3 font-semibold">{t('vod.col.member')}</th>
                  <th scope="col" className="px-4 py-3 font-semibold">{t('vod.col.status')}</th>
                  <th scope="col" className="px-4 py-3 font-semibold">{t('vod.col.via')}</th>
                  <th scope="col" className="px-4 py-3 font-semibold">{t('vod.col.when')}</th>
                  <th scope="col" className="px-4 py-3 font-semibold"><span className="sr-only">{t('vod.col.actions')}</span></th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {members.map((m) => (
                  <tr key={m.discord_id}>
                    <td className="px-4 py-3 text-bone font-medium">{m.display_name}</td>
                    <td className="px-4 py-3"><StatusPill status={m.status} /></td>
                    <td className="px-4 py-3 text-ash">{m.via ? t(`vod.via.${m.via}`) : '—'}</td>
                    <td className="px-4 py-3 text-ash">
                      {m.submitted_at ? fmtDatetime(m.submitted_at) : m.status === 'excused' ? t('vod.loaOnFile') : '—'}
                    </td>
                    <td className="px-4 py-3 text-right whitespace-nowrap">
                      {m.url ? <VodLink url={m.url} host={m.host} /> : (m.status === 'owed' || m.status === 'missing') && night.required ? (
                        <Button variant="ghost" size="none" className="text-sm" onClick={() => remind(m.discord_id)} disabled={busy === m.discord_id}>
                          {t('vod.remind')}
                        </Button>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </PageShell>
  );
}
