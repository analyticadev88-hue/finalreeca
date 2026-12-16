interface TripSearchResponse {
  data: unknown[];
  etag: string | null;
  fetchedAt: number;
}

interface TripSearchRequest {
  startedAt: number;
  promise: Promise<TripSearchResponse>;
}

const TRIP_SEARCH_CACHE_TTL = 2 * 60 * 1000;
const tripSearchRequests = new Map<string, TripSearchRequest>();

export function createTripSearchUrl(from: string, to: string, departureDate: string) {
  const params = new URLSearchParams({ from, to, departureDate });
  return `/api/trips?${params.toString()}`;
}

export function loadTripSearch<T>(
  url: string,
  options: { forceRefresh?: boolean } = {},
): Promise<{ data: T[]; etag: string | null; fetchedAt: number }> {
  const cached = tripSearchRequests.get(url);
  if (!options.forceRefresh && cached && Date.now() - cached.startedAt < TRIP_SEARCH_CACHE_TTL) {
    return cached.promise.then((result) => ({
      data: result.data as T[],
      etag: result.etag,
      fetchedAt: result.fetchedAt,
    }));
  }
  if (options.forceRefresh) tripSearchRequests.delete(url);

  const request: TripSearchRequest = {
    startedAt: Date.now(),
    promise: Promise.resolve({ data: [], etag: null, fetchedAt: Date.now() }),
  };

  request.promise = fetch(url).then(async (response) => {
    if (!response.ok) {
      const body = await response.text();
      let message = body || `Trip search failed with HTTP ${response.status}`;
      try {
        const errorBody = JSON.parse(body);
        if (typeof errorBody?.message === "string") message = errorBody.message;
      } catch {
        // Keep the response body as the error message when it is not JSON.
      }
      throw new Error(message);
    }

    const data: unknown = await response.json();
    if (!Array.isArray(data)) {
      throw new Error("Trip search returned an invalid response");
    }

    return { data, etag: response.headers.get("etag"), fetchedAt: Date.now() };
  }).catch((error: unknown) => {
    if (tripSearchRequests.get(url) === request) {
      tripSearchRequests.delete(url);
    }
    throw error;
  });

  tripSearchRequests.set(url, request);
  return request.promise.then((result) => ({
    data: result.data as T[],
    etag: result.etag,
    fetchedAt: result.fetchedAt,
  }));
}

export function prefetchTripSearch(from: string, to: string, departureDate: string) {
  return loadTripSearch(createTripSearchUrl(from, to, departureDate));
}
