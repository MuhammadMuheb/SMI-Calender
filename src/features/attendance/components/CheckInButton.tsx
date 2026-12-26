import { useCallback, useEffect, useRef, useState } from 'react';
import { LogIn, LogOut, MapPin, RefreshCw } from 'lucide-react';
import { toast } from 'sonner';
import { serverApi } from '@/lib/serverApi';
import { useGeolocation, type PositionFix } from '../hooks/useGeolocation';
import { getDistanceMeters, isWithinGeofence } from '../distance';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { MODE_LABELS, WorkModeBadge } from '@/features/work-arrangements/WorkModeBadge';
import { WorkSelect } from '@/features/work-arrangements/WorkFields';
import type { WorkSlot } from '../../../../shared/work-arrangements.mjs';
import type { CheckInData } from '../services/checkInsService';

interface Office { id: string; name: string; latitude: number | null; longitude: number | null; radius: number }
interface Status {
  active: CheckInData | null;
  optionalHoliday?: string | null;
  current: WorkSlot & { date: string; withinHours: boolean; start: string; end: string };
  validation: string; wfhValidation: string; enforceHours: boolean; offices: Office[];
}
const ATTENDANCE_TIMEOUT_MS = 20000;

function chooseOffice(offices: Office[], selected: string, fix: PositionFix | null) {
  const explicit = offices.find(office => office.id === selected);
  if (explicit || !fix) return explicit || offices[0];
  const ranked = offices.flatMap(office => {
    if (office.latitude === null || office.longitude === null) return [];
    const distance = getDistanceMeters(fix.latitude, fix.longitude, office.latitude, office.longitude);
    return [{ office, distance, within: isWithinGeofence(distance, office.radius, fix.accuracy) }];
  }).sort((a, b) => Number(b.within) - Number(a.within) || a.distance - b.distance);
  return ranked[0]?.office || offices[0];
}

export default function CheckInButton() {
  const geo = useGeolocation();
  const [status, setStatus] = useState<Status | null>(null);
  const [error, setError] = useState('');
  const [actionError, setActionError] = useState('');
  const [busy, setBusy] = useState(false);
  const [selectedLocation, setSelectedLocation] = useState('');
  const [checkInMode, setCheckInMode] = useState('scheduled');
  const request = useRef(0);
  const refresh = useCallback(async () => {
    const seq = ++request.current;
    try {
      const next = await serverApi<Status>('attendance', { action: 'status' }, ATTENDANCE_TIMEOUT_MS);
      if (seq === request.current) { setStatus(next); setError(''); return next; }
    } catch (e) {
      if (seq === request.current) setError(e instanceof Error ? e.message : 'Unable to load check-in status');
    }
  }, []);
  useEffect(() => {
    void refresh();
    const timer = setInterval(() => { if (document.visibilityState === 'visible') void refresh(); }, 30000);
    window.addEventListener('work-schedule-changed', refresh);
    window.addEventListener('focus', refresh);
    return () => {
      clearInterval(timer);
      window.removeEventListener('work-schedule-changed', refresh);
      window.removeEventListener('focus', refresh);
    };
  }, [refresh]);
  const current = status?.current;
  const active = status?.active;
  const offices = status?.offices ?? [];
  const office = chooseOffice(offices, selectedLocation, geo.fix);
  const chooseWfh = !active && checkInMode === 'wfh';
  const needsGps = !!status && (chooseWfh ? status.wfhValidation : status.validation) !== 'none';
  const switchAvailable = !!active && !!current && current.mode !== 'off' && (active.workType !== current.mode || active.arrangementId !== current.arrangementId);
  const needsOffice = !chooseWfh && current?.mode === 'on_site';
  function requestLocation() {
    if (!needsOffice || status?.validation !== 'office') return geo.requestPosition();
    return geo.requestPosition(coords => {
      const place = chooseOffice(offices, selectedLocation, coords);
      if (place?.latitude == null || place.longitude == null) return false;
      const distance = getDistanceMeters(coords.latitude, coords.longitude, place.latitude, place.longitude);
      return isWithinGeofence(distance, place.radius, coords.accuracy);
    });
  }
  const blocked = !status || !!error || current?.mode === 'off' || status.enforceHours && !current?.withinHours || needsOffice && !office;
  async function act(action: 'check-in' | 'switch-mode' | 'check-out') {
    setBusy(true);
    setActionError('');
    try {
      let data;
      if (action !== 'check-out') {
        const fix = needsGps ? await requestLocation() : null;
        if (needsGps && !fix) return;
        data = { checkInMode: chooseWfh ? 'wfh' : 'scheduled', locationId: needsOffice ? chooseOffice(offices, selectedLocation, fix)?.id : undefined, ...fix };
      }
      const result = await serverApi<Pick<Status, 'active'>>('attendance', { action, data }, ATTENDANCE_TIMEOUT_MS);
      ++request.current;
      setStatus(previous => previous && { ...previous, active: result.active });
      setCheckInMode('scheduled');
      toast.success(action === 'check-out' ? 'Checked out' : action === 'switch-mode' ? 'Work mode changed' : 'Checked in');
      void refresh();
    } catch (e) {
      setActionError(e instanceof Error ? e.message : 'Unable to update attendance');
      const priorId = active?.id;
      void refresh().then(latest => {
        if (latest && (action === 'check-out' ? !latest.active : latest.active && latest.active.id !== priorId)) setActionError('');
      });
    } finally { setBusy(false); }
  }
  const distance = geo.fix && office?.latitude != null && office.longitude != null
    ? Math.round(getDistanceMeters(geo.fix.latitude, geo.fix.longitude, office.latitude, office.longitude)) : null;
  return <Card><CardHeader><CardTitle>Check-in</CardTitle></CardHeader><CardContent className="space-y-3">
    {!status && !error && <p role="status">Loading your approved schedule…</p>}
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    {actionError && <p role="alert" className="text-sm text-destructive">{actionError}</p>}
    {current && <>{status?.optionalHoliday && <p className="text-sm">{status.optionalHoliday} · Check-in is optional today.</p>}
      <div className="flex flex-wrap items-center gap-2"><span className="text-sm">{status?.optionalHoliday ? 'Work mode' : 'Scheduled'}</span><WorkModeBadge mode={current.mode} /><span className="text-sm text-muted-foreground">{current.shiftStart}–{current.shiftEnd} · {current.timezone}</span></div>
      {current.mode === 'off' && <p className="text-sm">{current.reason}</p>}
      {status?.enforceHours && !current.withinHours && <p className="text-sm">Check-in opens during your approved working hours and early arrival allowance.</p>}
    </>}
    {active && <div className="space-y-2"><p className="text-sm">Checked in at {new Date(active.checkInAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} · {active.workType === 'remote' ? 'Remote' : active.locationName}</p><Button variant="outline" className="h-11 w-full sm:w-auto" disabled={busy || geo.loading} onClick={() => void act('check-out')}><LogOut />Check out</Button></div>}
    {current && (!active || switchAvailable) && current.mode !== 'off' && <>
      {!active && current.mode !== 'wfh' && <WorkSelect label="Check-in mode" value={checkInMode} disabled={busy || geo.loading}
        onChange={e => { setCheckInMode(e.target.value); setActionError(''); }}>
        <option value="scheduled">{MODE_LABELS[current.mode]}</option><option value="wfh">Work from home (WFH)</option>
      </WorkSelect>}
      {needsOffice && <WorkSelect label="Office location" disabled={!offices.length || busy || geo.loading}
        value={needsGps && offices.length > 1 && !offices.some(l => l.id === selectedLocation) ? '' : office?.id || ''}
        onChange={e => { setSelectedLocation(e.target.value); setActionError(''); }}>
        {!offices.length && <option value="">No eligible offices</option>}
        {needsGps && offices.length > 1 && <option value="">Choose automatically using my location</option>}
        {offices.map(l => <option key={l.id} value={l.id}>{l.name}</option>)}
      </WorkSelect>}
      {needsOffice && !office && <p role="status" className="text-sm">No active office is available to your job role. Ask an administrator to check your office assignment.</p>}
      {needsGps && (!needsOffice || office) && <div className="space-y-2"><p className="text-sm text-muted-foreground">{geo.loading ? 'Getting your location…' : geo.fix ? `Location available${geo.fix.accuracy != null ? ` (±${Math.round(geo.fix.accuracy)} m)` : ''}.` : 'Your current location is required for this check-in.'} {needsOffice && distance !== null && office ? `${distance} m from ${office.name}.` : ''}</p>
        {geo.error && <p role="alert" className="text-sm text-destructive">{geo.error}</p>}
        {needsOffice && geo.fix && office && distance !== null && !isWithinGeofence(distance, office.radius, geo.fix.accuracy) && <p className="text-sm">Your phone places you outside the check-in area. If you are at {office.name}, enable precise location and try again near a window or entrance.</p>}
        <Button variant="outline" className="h-11" disabled={busy || geo.loading} onClick={() => { setActionError(''); void requestLocation(); }}><MapPin />{geo.fix ? 'Refresh location' : 'Enable location'}</Button></div>}
      <Button className="h-11 w-full sm:w-auto" disabled={busy || blocked || geo.loading} onClick={() => void act(switchAvailable ? 'switch-mode' : 'check-in')}><LogIn />{busy ? geo.loading ? 'Getting location…' : 'Saving…' : switchAvailable ? 'Switch to scheduled mode' : 'Check in'}</Button>
    </>}
    <Button variant="ghost" className="h-11" disabled={busy} onClick={() => void refresh()}><RefreshCw />Refresh status</Button>
  </CardContent></Card>;
}
