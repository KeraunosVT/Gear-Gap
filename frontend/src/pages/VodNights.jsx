// frontend/src/pages/VodNights.jsx — officers: which nights need VODs.
//
// The settings decide it by event type: every Siege, say. Each logged night
// then has its own switch, which beats the rule either way; flipping it back
// to what the rule says goes back to following the rule. Who owes a VOD is
// whoever that night's attendance counted, so a night only appears here once
// attendance has been taken.
import { useState, useEffect, useCallback } from 'react';
import { Link } from 'react-router-dom';
import axios from 'axios';
import { Clapperboard, Loader2 } from 'lucide-react';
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
import { CATEGORIES, OTHER, categoryOf } from '../eventCategories';
import { fmtDatetime, fmtGuildDay } from '../timeUtils';

const SELECT = 'bg-hall border border-line rounded-lg px-3 py-2 text-sm text-bone focus:outline-none focus:border-brass';
const DUE_CHOICES = [12, 24, 48, 72, 96, 168];
const REMIND_CHOICES = [0, 1, 3, 6, 12, 24];

export function Toggle({ on, label, onChange, disabled }) {
  return (
    <button
      type="button" role="switch" aria-checked={on} aria-label={label} disabled={disabled}
      onClick={() => onChange(!on)}
      className={`w-11 h-6 rounded-full p-0.5 flex shrink-0 transition-colors disabled:opacity-40 ${on ? 'bg-brass justify-end' : 'bg-line justify-start'}`}
    >
      <span className="w-5 h-5 rounded-full bg-bone block" />
    </button>
  );
}

function Settings({ settings, onSaved }) {
  const { t } = useT();
  const [draft, setDraft] = useState(settings);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => { setDraft(settings); }, [settings]);

  const dirty = JSON.stringify([...draft.categories].sort()) !== JSON.stringify([...settings.categories].sort())
    || draft.due_hours !== settings.due_hours || draft.remind_hours !== settings.remind_hours || draft.dm_after !== settings.dm_after;
  const toggleCat = (key) => setDraft((d) => ({
    ...d, categories: d.categories.includes(key) ? d.categories.filter((k) => k !== key) : [...d.categories, key],
  }));

  const save = async () => {
    setSaving(true);
    setError('');
    try {
      const { data } = await axios.put('/api/admin/vods/settings', {
        categories: draft.categories, due_hours: draft.due_hours, remind_hours: draft.remind_hours, dm_after: draft.dm_after,
      });
      onSaved(data.settings);
    } catch (err) {
      setError(err.response?.data?.error || t('vod.settingsFailed'));
    } finally {
      setSaving(false);
    }
  };

  const hours = (h) => t('vod.hoursAfter', { n: h });
  return (
    <section className="panel rounded-lg p-5 mb-10 space-y-5">
      <div>
        <div className="eyebrow text-[10px] text-brass mb-2">{t('vod.alwaysFor')}</div>
        <div className="flex flex-wrap gap-2">
          {[...CATEGORIES, OTHER].map((c) => {
            const on = draft.categories.includes(c.key);
            return (
              <button
                key={c.key} type="button" aria-pressed={on} onClick={() => toggleCat(c.key)}
                className={`inline-flex items-center gap-2 px-3 py-1.5 rounded-full text-sm border transition-colors ${on ? 'border-brass bg-panelup text-bone' : 'border-line text-ash hover:text-bone'}`}
              >
                <span className="w-2 h-2 rounded-full" style={{ background: c.color }} aria-hidden="true" />
                {t(`cat.${c.key}`)}
              </button>
            );
          })}
        </div>
      </div>
      <div className="flex flex-wrap gap-5 items-end">
        <label>
          <span className="eyebrow text-[10px] text-ash/75 block mb-1.5">{t('vod.due')}</span>
          <select className={SELECT} value={draft.due_hours} onChange={(e) => setDraft({ ...draft, due_hours: Number(e.target.value) })}>
            {[...new Set([...DUE_CHOICES, settings.due_hours])].sort((a, b) => a - b).map((h) => <option key={h} value={h}>{hours(h)}</option>)}
          </select>
        </label>
        <label>
          <span className="eyebrow text-[10px] text-ash/75 block mb-1.5">{t('vod.reminder')}</span>
          <select className={SELECT} value={draft.remind_hours} onChange={(e) => setDraft({ ...draft, remind_hours: Number(e.target.value) })}>
            {[...new Set([...REMIND_CHOICES, settings.remind_hours])].sort((a, b) => a - b).map((h) => (
              <option key={h} value={h}>{h === 0 ? t('vod.noReminder') : t('vod.hoursBefore', { n: h })}</option>
            ))}
          </select>
        </label>
        <label className="flex items-center gap-3 pb-1.5 text-sm text-bone">
          <Toggle on={draft.dm_after} label={t('vod.dmAfter')} onChange={(v) => setDraft({ ...draft, dm_after: v })} />
          {t('vod.dmAfter')}
        </label>
        <Button size="sm" onClick={save} disabled={saving || !dirty} className="ml-auto">
          {saving && <Loader2 className="w-4 h-4 animate-spin" />} {t('vod.saveSettings')}
        </Button>
      </div>
      <p className="text-xs text-ash">{t('vod.settingsHint')}</p>
      {error && <p className="text-sm text-oxblood">{error}</p>}
    </section>
  );
}

export default function VodNights() {
  const { t } = useT();
  const { can } = useAuth();
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(null);
  const [msg, flash] = useFlash();

  const load = useCallback(() => axios.get('/api/admin/vods')
    .then((res) => { setData(res.data); setError(''); })
    .catch((err) => setError(err.response?.data?.error || t('vod.loadFailed'))), [t]);

  useEffect(() => { if (can('attendance')) load(); }, [load, can]);

  if (!can('attendance')) return <RestrictedGate />;

  // The switch sends what the night should be. Matching the rule clears the
  // override, so a later change to the rule reaches this night again.
  const setRequired = async (night, on) => {
    setBusy(night.id);
    try {
      await axios.put(`/api/admin/vods/nights/${night.id}/required`, { required: on === night.rule_required ? null : on });
      await load();
    } catch (err) {
      flash(err.response?.data?.error || t('vod.saveFailed'), false);
    } finally {
      setBusy(null);
    }
  };

  const nights = data?.nights || [];
  const why = (n) => (n.override === null
    ? (n.required ? t('vod.byRule', { type: t(`cat.${n.category}`) }) : t('vod.notRequired'))
    : (n.required ? t('vod.onForNight') : t('vod.offForNight')));

  return (
    <PageShell>
      <EventsNav />
      <div className="flex items-center gap-3 mb-2">
        <Clapperboard className="w-6 h-6 text-brass" />
        <h1 className="font-display text-2xl tracking-wide text-bone">{t('vod.officerTitle')}</h1>
      </div>
      <p className="text-ash text-sm mb-8">{t('vod.officerIntro')}</p>

      <Toast msg={msg} />

      {!data && !error && <EmptyState>{t('common.loading')}</EmptyState>}
      {error && !data && <ErrorState title={t('vod.unreachable')} message={error} onRetry={load} />}
      {data && (
        <>
          <Settings settings={data.settings} onSaved={() => { flash(t('vod.settingsSaved')); load(); }} />

          <div className="flex items-baseline justify-between gap-3 flex-wrap mb-3">
            <h2 className="font-display text-lg tracking-wide text-bone">{t('vod.loggedNights')}</h2>
            <span className="text-xs text-ash">{t('vod.nightsNeeding', { n: nights.filter((n) => n.required).length, total: nights.length })}</span>
          </div>
          {!data.loa_checked && <p className="text-xs text-oxblood mb-3">{t('vod.loaUnchecked')}</p>}
          {nights.length === 0 ? (
            <EmptyState>{t('vod.noNights')}</EmptyState>
          ) : (
            <div className="panel rounded-lg divide-y divide-line">
              {nights.map((n) => {
                const cat = categoryOf(n.title, n.category);
                const c = n.counts;
                const owing = c.attendees - c.excused;
                return (
                  <div key={n.id} className="flex items-center gap-4 px-5 py-3.5 flex-wrap">
                    <span className="w-2.5 h-2.5 rounded-full shrink-0" style={{ background: cat.color }} aria-hidden="true" />
                    <div className="flex-1 min-w-[14rem]">
                      <div className="text-bone font-medium">{n.title}</div>
                      <div className="text-xs text-ash">
                        {fmtGuildDay(n.event_date)}
                        {n.required && <> · {t(Date.parse(n.due_at) < Date.now() ? 'vod.wasDueShort' : 'vod.dueShort', { when: fmtDatetime(n.due_at) })}</>}
                      </div>
                    </div>
                    {n.required && (
                      <span className="text-sm text-ash">
                        {t('vod.sentOf', { sent: c.sent + c.late, total: owing })}
                        {c.missing > 0 && <span className="text-oxblood"> · {t('vod.missingCount', { n: c.missing })}</span>}
                      </span>
                    )}
                    <span className={`text-xs ${n.override === null ? 'text-ash' : 'text-brassbright'}`}>{why(n)}</span>
                    <Toggle
                      on={n.required} disabled={busy === n.id}
                      label={t('vod.requiredFor', { title: n.title, date: fmtGuildDay(n.event_date) })}
                      onChange={(v) => setRequired(n, v)}
                    />
                    {n.required
                      ? <Link to={`/admin/vods/${n.id}`} className="text-sm text-brass hover:text-brassbright w-16 text-right">{t('vod.review')}</Link>
                      : <span className="w-16" aria-hidden="true" />}
                  </div>
                );
              })}
            </div>
          )}
        </>
      )}
    </PageShell>
  );
}
