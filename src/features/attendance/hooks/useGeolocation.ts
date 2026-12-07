import { useState } from 'react';
import { readOfficePosition } from '../officePosition';

export interface PositionFix { latitude: number; longitude: number; accuracy: number | null }

function readPosition(highAccuracy: boolean, maximumAge: number): Promise<GeolocationPosition> {
  const timeout = highAccuracy ? 12000 : 20000;
  // A browser can leave the native permission prompt pending beyond its GPS timeout.
  let timer: ReturnType<typeof setTimeout>;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('Location request timed out. Allow location for this site, then try again.')), timeout);
  });
  const position = new Promise<GeolocationPosition>((resolve, reject) => navigator.geolocation.getCurrentPosition(resolve, reject, {
    enableHighAccuracy: highAccuracy, maximumAge, timeout,
  }));
  return Promise.race([position, deadline]).finally(() => clearTimeout(timer));
}

export function useGeolocation() {
  const [fix, setFix] = useState<PositionFix | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  async function requestPosition(atOffice?: (coords: GeolocationCoordinates) => boolean) {
    setFix(null);
    setLoading(true);
    setError('');
    try {
      if (!navigator.geolocation) throw new Error('Geolocation is not supported by your browser.');
      let position;
      try {
        position = atOffice ? await readOfficePosition(navigator.geolocation, atOffice) : await readPosition(true, 0);
      } catch (err) {
        if ((err as GeolocationPositionError).code === 1) throw err;
        position = await readPosition(false, 0);
      }
      const { latitude, longitude, accuracy } = position.coords;
      const result = { latitude, longitude, accuracy: Number.isFinite(accuracy) ? accuracy : null };
      setFix(result);
      return result;
    } catch (err) {
      const code = (err as GeolocationPositionError).code;
      const android = /Android/i.test(navigator.userAgent);
      const message = code === 1 ? android
        ? 'Location access denied. Allow location for this calendar in your browser’s site settings. In Android Settings, allow precise location for the browser or calendar app, then return here and try again.'
        : 'Location access denied. Allow location for this site, then try again.'
        : code === 3 ? 'Location request timed out. Move near a window or turn on Wi-Fi, then try again.'
        : err instanceof Error ? err.message : 'Location unavailable. Move near a window or turn on Wi-Fi, then try again.';
      setError(message);
      return null;
    } finally { setLoading(false); }
  }
  return { fix, loading, error, requestPosition };
}
