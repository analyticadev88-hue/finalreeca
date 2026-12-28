export interface BookingRoute {
  id: string;
  name: string;
  origin: string;
  destination: string;
  active: boolean;
}

export const defaultBookingRoutes: BookingRoute[] = [
  { id: 'default-3', name: 'Gaborone to Rustenburg', origin: 'Gaborone', destination: 'Rustenburg', active: true },
  { id: 'default-4', name: 'Rustenburg to Gaborone', origin: 'Rustenburg', destination: 'Gaborone', active: true },
  { id: 'default-5', name: 'Gaborone to Maun', origin: 'Gaborone', destination: 'Maun', active: true },
  { id: 'default-6', name: 'Maun to Gaborone', origin: 'Maun', destination: 'Gaborone', active: true },
  { id: 'default-8', name: 'Gaborone to Ghanzi', origin: 'Gaborone', destination: 'Ghanzi', active: true },
  { id: 'default-9', name: "Gaborone to D'Kar", origin: 'Gaborone', destination: "D'Kar", active: true },
  { id: 'default-10', name: 'Gaborone to Sandfire', origin: 'Gaborone', destination: 'Sandfire', active: true },
  { id: 'default-11', name: 'Gaborone to Sehithwa', origin: 'Gaborone', destination: 'Sehithwa', active: true },
  { id: 'default-12', name: 'Gaborone to Toteng', origin: 'Gaborone', destination: 'Toteng', active: true },
  { id: 'default-13', name: 'Kumakwane to Maun', origin: 'Kumakwane', destination: 'Maun', active: true },
  { id: 'default-14', name: 'Thamaga to Maun', origin: 'Thamaga', destination: 'Maun', active: true },
  { id: 'default-15', name: 'Moshupa to Maun', origin: 'Moshupa', destination: 'Maun', active: true },
  { id: 'default-16', name: 'Kanye to Maun', origin: 'Kanye', destination: 'Maun', active: true },
  { id: 'default-17', name: 'Jwaneng to Maun', origin: 'Jwaneng', destination: 'Maun', active: true },
  { id: 'default-18', name: 'Kang to Maun', origin: 'Kang', destination: 'Maun', active: true },
  { id: 'default-20', name: 'Kanye to Toteng', origin: 'Kanye', destination: 'Toteng', active: true },
  { id: 'default-21', name: 'Jwaneng to Toteng', origin: 'Jwaneng', destination: 'Toteng', active: true },
  { id: 'default-23', name: 'Maun to Kang', origin: 'Maun', destination: 'Kang', active: true },
  { id: 'default-24', name: 'Maun to Jwaneng', origin: 'Maun', destination: 'Jwaneng', active: true },
  { id: 'default-25', name: 'Maun to Kanye', origin: 'Maun', destination: 'Kanye', active: true },
  { id: 'default-26', name: 'Maun to Moshupa', origin: 'Maun', destination: 'Moshupa', active: true },
  { id: 'default-27', name: 'Maun to Thamaga', origin: 'Maun', destination: 'Thamaga', active: true },
  { id: 'default-28', name: 'Maun to Kumakwane', origin: 'Maun', destination: 'Kumakwane', active: true },
  { id: 'default-29', name: 'Toteng to Gaborone', origin: 'Toteng', destination: 'Gaborone', active: true },
  { id: 'default-30', name: 'Sehithwa to Gaborone', origin: 'Sehithwa', destination: 'Gaborone', active: true },
  { id: 'default-31', name: 'Sandfire to Gaborone', origin: 'Sandfire', destination: 'Gaborone', active: true },
  { id: 'default-32', name: "D'Kar to Gaborone", origin: "D'Kar", destination: 'Gaborone', active: true },
  { id: 'default-33', name: 'Ghanzi to Gaborone', origin: 'Ghanzi', destination: 'Gaborone', active: true },
  { id: 'default-35', name: 'Toteng to Jwaneng', origin: 'Toteng', destination: 'Jwaneng', active: true },
  { id: 'default-36', name: 'Toteng to Kanye', origin: 'Toteng', destination: 'Kanye', active: true },
];

const isRoute = (value: unknown): value is BookingRoute =>
  typeof value === 'object' &&
  value !== null &&
  'name' in value &&
  typeof value.name === 'string' &&
  'origin' in value &&
  typeof value.origin === 'string' &&
  'destination' in value &&
  typeof value.destination === 'string';

const isSearchableRoute = (route: BookingRoute): boolean => {
  if (/or tambo/i.test(`${route.name} ${route.origin} ${route.destination}`)) return false;
  const normalizeCity = (city: string) => {
    const normalized = city.trim().toLowerCase();
    return normalized === 'gabs' ? 'gaborone' : normalized;
  };
  const hiddenPairs = new Set([
    'gaborone|kang',
    'kang|gaborone',
    'maun|ghanzi',
    'ghanzi|maun',
  ]);
  return !hiddenPairs.has(`${normalizeCity(route.origin)}|${normalizeCity(route.destination)}`);
};

export function getSearchableBookingRoutes(dynamicRoutes: unknown = []): BookingRoute[] {
  const dynamic = Array.isArray(dynamicRoutes)
    ? dynamicRoutes.filter(isRoute).map((route) => ({
        ...route,
        id: typeof route.id === 'string' ? route.id : route.name,
        active: typeof route.active === 'boolean' ? route.active : true,
      }))
    : [];
  const combined = [...defaultBookingRoutes, ...dynamic];
  return combined
    .filter((route, index) => index === combined.findIndex((candidate) =>
      candidate.name.toLowerCase() === route.name.toLowerCase()
    ))
    .filter(isSearchableRoute);
}

export function getBookingDestinationOptions(routes: BookingRoute[], origin: string): string[] {
  const normalizedOrigin = origin.trim().toLowerCase();
  return Array.from(new Set(
    routes
      .filter((route) => route.origin.trim().toLowerCase() === normalizedOrigin)
      .map((route) => route.destination)
  )).sort((left, right) => left.localeCompare(right));
}
