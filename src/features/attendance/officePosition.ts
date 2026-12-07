// An indoor phone can report its network location before the GPS fix arrives.
export async function readOfficePosition(geolocation: Geolocation, atOffice: (coords: GeolocationCoordinates) => boolean): Promise<GeolocationPosition> {
  const timeout = 15000;
  let watch: number | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await new Promise<GeolocationPosition>((resolve, reject) => {
      let best: GeolocationPosition | undefined;
      const finish = () => best ? resolve(best) : reject(new Error('Location request timed out. Check that Location is on, then try again.'));
      timer = setTimeout(finish, timeout);
      watch = geolocation.watchPosition(position => {
        if (!best || position.coords.accuracy <= best.coords.accuracy) best = position;
        if (atOffice(position.coords)) resolve(position);
      }, error => {
        if (error.code === 1) reject(error);
        else if (error.code === 3) finish();
        // A location provider may recover from POSITION_UNAVAILABLE during the watch.
      }, { enableHighAccuracy: true, maximumAge: 0, timeout });
    });
  } finally {
    clearTimeout(timer);
    if (watch !== undefined) geolocation.clearWatch(watch);
  }
}
