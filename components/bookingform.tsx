// BookingForm.tsx
import { useState, useEffect } from "react";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Calendar } from "@/components/ui/calendar";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Checkbox } from "@/components/ui/checkbox";
import { format } from "date-fns";
import { Calendar as CalendarIcon, Loader2, MapPin, Users, Bus } from "lucide-react";
import { cn } from "@/lib/utils";
import { prefetchTripSearch } from "@/lib/tripSearchPrefetch";

interface BookingFormProps {
  onSearch: (data: any) => void;
  agentInfo?: any;
  onHireBus?: () => void;
}

interface Route {
  id: string;
  name: string;
  origin: string;
  destination: string;
  active: boolean;
}

export default function BookingForm({ onSearch, agentInfo, onHireBus }: BookingFormProps) {
  const [fromLocation, setFromLocation] = useState("Gaborone");
  const [toLocation, setToLocation] = useState("");  // Start empty - let user choose
  const [departureDate, setDepartureDate] = useState<Date>();
  const [returnDate, setReturnDate] = useState<Date>();
  const [isReturnTrip, setIsReturnTrip] = useState(false);
  const [totalSeats, setTotalSeats] = useState("1");
  const [routes, setRoutes] = useState<Route[]>([]);
  const [loadingRoutes, setLoadingRoutes] = useState(true);
  // Days that actually have trips for the selected route (YYYY-MM-DD keys)
  const [availableDepartureDates, setAvailableDepartureDates] = useState<Set<string>>(new Set());
  // Days where the bus runs but every seat is taken — selectable, but flagged
  const [soldOutDates, setSoldOutDates] = useState<Set<string>>(new Set());
  const [routeDatesLoaded, setRouteDatesLoaded] = useState(false);
  const [routeDatesLoading, setRouteDatesLoading] = useState(false);
  const [availableReturnDates, setAvailableReturnDates] = useState<Set<string>>(new Set());
  const [soldOutReturnDates, setSoldOutReturnDates] = useState<Set<string>>(new Set());
  const [returnRouteDatesLoaded, setReturnRouteDatesLoaded] = useState(false);
  const [returnRouteDatesLoading, setReturnRouteDatesLoading] = useState(false);
  const [departureCalendarOpen, setDepartureCalendarOpen] = useState(false);
  const [returnCalendarOpen, setReturnCalendarOpen] = useState(false);

  // Fetch bookable dates for the selected route so the calendar can show
  // which days have trips before the user searches.
  useEffect(() => {
    if (!fromLocation || !toLocation) {
      setAvailableDepartureDates(new Set());
      setSoldOutDates(new Set());
      setRouteDatesLoaded(false);
      setRouteDatesLoading(false);
      return;
    }
    let cancelled = false;
    setAvailableDepartureDates(new Set());
    setSoldOutDates(new Set());
    setRouteDatesLoaded(false);
    setRouteDatesLoading(true);
    const loadDates = async () => {
      try {
        const res = await fetch(
          `/api/trips/available-dates?from=${encodeURIComponent(fromLocation)}&to=${encodeURIComponent(toLocation)}`
        );
        if (!res.ok) throw new Error(`Failed to load trip dates (HTTP ${res.status})`);
        const data: unknown = await res.json();
        if (!data || typeof data !== "object") throw new Error("Trip dates response was invalid");
        const dateData = data as { dates?: unknown; soldOutDates?: unknown };
        if (!cancelled) {
          const dates = Array.isArray(dateData.dates) ? dateData.dates.filter((date): date is string => typeof date === "string") : [];
          const soldOut = Array.isArray(dateData.soldOutDates) ? dateData.soldOutDates.filter((date): date is string => typeof date === "string") : [];
          setAvailableDepartureDates(new Set(dates));
          setSoldOutDates(new Set(soldOut));
          setRouteDatesLoaded(true);
          // Clear a previously picked date that has no trips on the new route
          setDepartureDate((prev) => {
            if (prev && dates.length > 0 && !dates.includes(format(prev, "yyyy-MM-dd"))) {
              return undefined;
            }
            return prev;
          });
        }
      } catch (error) {
        console.error("Failed to load departure dates:", error);
        if (!cancelled) {
          setAvailableDepartureDates(new Set());
          setSoldOutDates(new Set());
          setRouteDatesLoaded(false);
        }
      } finally {
        if (!cancelled) setRouteDatesLoading(false);
      }
    };
    loadDates();
    return () => { cancelled = true; };
  }, [fromLocation, toLocation]);

  useEffect(() => {
    if (!isReturnTrip || !fromLocation || !toLocation) {
      setAvailableReturnDates(new Set());
      setSoldOutReturnDates(new Set());
      setReturnRouteDatesLoaded(false);
      setReturnRouteDatesLoading(false);
      return;
    }

    let cancelled = false;
    setAvailableReturnDates(new Set());
    setSoldOutReturnDates(new Set());
    setReturnRouteDatesLoaded(false);
    setReturnRouteDatesLoading(true);

    const loadReturnDates = async () => {
      try {
        const response = await fetch(
          `/api/trips/available-dates?from=${encodeURIComponent(toLocation)}&to=${encodeURIComponent(fromLocation)}`
        );
        if (!response.ok) throw new Error(`Failed to load return dates (HTTP ${response.status})`);
        const data: unknown = await response.json();
        if (!data || typeof data !== "object") throw new Error("Return dates response was invalid");
        const dateData = data as { dates?: unknown; soldOutDates?: unknown };
        if (!cancelled) {
          const dates = Array.isArray(dateData.dates) ? dateData.dates.filter((date): date is string => typeof date === "string") : [];
          const soldOut = Array.isArray(dateData.soldOutDates) ? dateData.soldOutDates.filter((date): date is string => typeof date === "string") : [];
          setAvailableReturnDates(new Set(dates));
          setSoldOutReturnDates(new Set(soldOut));
          setReturnRouteDatesLoaded(true);
          setReturnDate((previous) => {
            if (previous && dates.length > 0 && !dates.includes(format(previous, "yyyy-MM-dd"))) {
              return undefined;
            }
            return previous;
          });
        }
      } catch (error) {
        console.error("Failed to load return dates:", error);
        if (!cancelled) {
          setAvailableReturnDates(new Set());
          setSoldOutReturnDates(new Set());
          setReturnRouteDatesLoaded(false);
        }
      } finally {
        if (!cancelled) setReturnRouteDatesLoading(false);
      }
    };

    loadReturnDates();
    return () => { cancelled = true; };
  }, [fromLocation, toLocation, isReturnTrip]);

  useEffect(() => {
    if (!fromLocation || !toLocation || !departureDate) return;
    const departureDateKey = format(departureDate, "yyyy-MM-dd");
    prefetchTripSearch(fromLocation, toLocation, departureDateKey).catch((error: unknown) => {
      console.error("Failed to preload departure trips:", error);
    });
  }, [fromLocation, toLocation, departureDate]);

  useEffect(() => {
    if (!isReturnTrip || !fromLocation || !toLocation || !returnDate) return;
    const returnDateKey = format(returnDate, "yyyy-MM-dd");
    prefetchTripSearch(toLocation, fromLocation, returnDateKey).catch((error: unknown) => {
      console.error("Failed to preload return trips:", error);
    });
  }, [fromLocation, toLocation, isReturnTrip, returnDate]);

  // OR Tambo routes are suspended — keep them out of the search options even
  // if they still exist in the routes table.
  const isOrTamboRoute = (route: Route) =>
    /or tambo/i.test(route.name) || /or tambo/i.test(route.origin) || /or tambo/i.test(route.destination);

  const hiddenSearchRoutePairs = new Set([
    'gaborone|kang',
    'kang|gaborone',
    'maun|ghanzi',
    'ghanzi|maun',
  ]);
  const normalizeSearchCity = (city: string) => {
    const normalized = city.trim().toLowerCase();
    return normalized === 'gabs' ? 'gaborone' : normalized;
  };
  const isHiddenSearchRoute = (route: Route) =>
    hiddenSearchRoutePairs.has(
      `${normalizeSearchCity(route.origin)}|${normalizeSearchCity(route.destination)}`
    );

  // Default hardcoded routes (always available). OR Tambo routes intentionally
  // excluded — the route is blocked.
  const defaultRoutes: Route[] = [
    { id: 'default-3', name: 'Gaborone to Rustenburg', origin: 'Gaborone', destination: 'Rustenburg', active: true },
    { id: 'default-4', name: 'Rustenburg to Gaborone', origin: 'Rustenburg', destination: 'Gaborone', active: true },
    { id: 'default-5', name: 'Gaborone to Maun', origin: 'Gaborone', destination: 'Maun', active: true },
    { id: 'default-6', name: 'Maun to Gaborone', origin: 'Maun', destination: 'Gaborone', active: true },
    // Corridor: northbound day (Gaborone → Maun bus)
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
    // Corridor: southbound day (Maun → Gaborone bus)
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

  // Fetch available routes on mount
  useEffect(() => {
    const fetchRoutes = async () => {
      try {
        const response = await fetch('/api/admin/routes');
        if (response.ok) {
          const data = await response.json();
          // Combine dynamic routes with defaults, removing duplicates and
          // blocking OR Tambo (route suspended — must not be searchable)
          const combinedRoutes = [...defaultRoutes, ...data];
          const uniqueRoutes = combinedRoutes.filter((route, index, self) =>
            index === self.findIndex(r => r.name.toLowerCase() === route.name.toLowerCase())
          ).filter((route) => !isOrTamboRoute(route) && !isHiddenSearchRoute(route));
          setRoutes(uniqueRoutes);
        } else {
          // Use only defaults if API fails
          setRoutes(defaultRoutes.filter((route) => !isOrTamboRoute(route) && !isHiddenSearchRoute(route)));
        }
      } catch (error) {
        console.error('Failed to fetch routes:', error);
        // Keep default hardcoded routes as fallback
        setRoutes(defaultRoutes.filter((route) => !isOrTamboRoute(route) && !isHiddenSearchRoute(route)));
      } finally {
        setLoadingRoutes(false);
      }
    };

    fetchRoutes();
  }, []);

  // Get unique origin cities (departure points)
  const originCities = Array.from(new Set(routes.map(r => r.origin))).sort();

  // Get destination cities based on selected origin
  const destinationCities = Array.from(
    new Set(
      routes
        .filter(r => r.origin.toLowerCase() === fromLocation.toLowerCase())
        .map(r => r.destination)
    )
  ).sort();

  // Auto-update destination only if it becomes invalid (due to route changes)
  // But don't auto-assign on initial load or when user hasn't selected yet
  useEffect(() => {
    if (toLocation && !destinationCities.includes(toLocation) && destinationCities.length > 0) {
      // Only auto-update if they had a selection that's no longer valid
      setToLocation("");  // Reset to let user choose new destination
    }
  }, [destinationCities]);

  const getToday = () => {
    const today = new Date();
    return new Date(today.getFullYear(), today.getMonth(), today.getDate());
  };

  const isDateBeforeToday = (date: Date) => {
    const today = getToday();
    const checkDate = new Date(date.getFullYear(), date.getMonth(), date.getDate());
    return checkDate < today;
  };

  const hasTripOnDate = (date: Date) => availableDepartureDates.has(format(date, "yyyy-MM-dd"));
  const isSoldOutDate = (date: Date) => soldOutDates.has(format(date, "yyyy-MM-dd"));
  const hasReturnTripOnDate = (date: Date) => availableReturnDates.has(format(date, "yyyy-MM-dd"));
  const isReturnSoldOutDate = (date: Date) => soldOutReturnDates.has(format(date, "yyyy-MM-dd"));

  const isDepartureDateDisabled = (date: Date) => {
    if (isDateBeforeToday(date)) return true;
    // Once the route's dates are known, only allow days that have trips —
    // available or sold out — unless the route has no upcoming trips at all,
    // in which case keep dates enabled so the search can still tell the user
    // nothing was found.
    const hasAnyDates = availableDepartureDates.size > 0 || soldOutDates.size > 0;
    if (routeDatesLoaded && hasAnyDates) return !hasTripOnDate(date) && !isSoldOutDate(date);
    return false;
  };

  const isReturnDateDisabled = (date: Date) => {
    const minDate = departureDate || getToday();
    const checkDate = new Date(date.getFullYear(), date.getMonth(), date.getDate());
    const minDateCheck = new Date(minDate.getFullYear(), minDate.getMonth(), minDate.getDate());
    if (checkDate < minDateCheck) return true;
    const hasAnyDates = availableReturnDates.size > 0 || soldOutReturnDates.size > 0;
    if (returnRouteDatesLoaded && hasAnyDates) {
      return !hasReturnTripOnDate(date) && !isReturnSoldOutDate(date);
    }
    return false;
  };

  const handleSearch = () => {
    if (!fromLocation) {
      alert("Please select a departure location");
      return;
    }
    
    if (!toLocation) {
      alert("Please select a destination");
      return;
    }
    
    if (!departureDate) {
      alert("Please select a departure date");
      return;
    }
    
    if (isReturnTrip && !returnDate) {
      alert("Please select a return date");
      return;
    }

    onSearch({
      from: fromLocation,
      to: toLocation,
      date: departureDate,
      returnDate: isReturnTrip ? returnDate : null,
      seats: Number.parseInt(totalSeats),
    });
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-col lg:flex-row lg:items-end gap-4 lg:gap-0">
        {/* From */}
        <div className="flex-1 min-w-0 px-0 lg:px-4 py-1">
          <Label className="text-xs font-semibold uppercase tracking-wider text-gray-500 mb-1.5 block">
            From
          </Label>
          <Select value={fromLocation} onValueChange={setFromLocation} disabled={loadingRoutes}>
            <SelectTrigger className="h-12 border-0 bg-transparent shadow-none p-0 text-base font-medium text-gray-900 focus:ring-0 [&>svg]:hidden">
              <div className="flex items-center gap-2 w-full">
                <MapPin className="w-4 h-4 text-gray-400 shrink-0" />
                <SelectValue placeholder={loadingRoutes ? "Loading..." : "Select origin"} />
              </div>
            </SelectTrigger>
            <SelectContent>
              {originCities.map((city) => (
                <SelectItem key={city} value={city}>{city}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        <div className="hidden lg:block w-px h-14 bg-gray-200 self-center" />

        {/* To */}
        <div className="flex-1 min-w-0 px-0 lg:px-4 py-1">
          <Label className="text-xs font-semibold uppercase tracking-wider text-gray-500 mb-1.5 block">
            To
          </Label>
          <Select value={toLocation} onValueChange={setToLocation} disabled={loadingRoutes || destinationCities.length === 0}>
            <SelectTrigger className="h-12 border-0 bg-transparent shadow-none p-0 text-base font-medium text-gray-900 focus:ring-0 [&>svg]:hidden">
              <div className="flex items-center gap-2 w-full">
                <MapPin className="w-4 h-4 text-gray-400 shrink-0" />
                <SelectValue placeholder={loadingRoutes ? "Loading..." : "Select destination"} />
              </div>
            </SelectTrigger>
            <SelectContent>
              {destinationCities.map((city) => (
                <SelectItem key={city} value={city}>{city}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        <div className="hidden lg:block w-px h-14 bg-gray-200 self-center" />

        {/* Departure Date */}
        <div className="flex-1 min-w-0 px-0 lg:px-4 py-1">
          <Label className="text-xs font-semibold uppercase tracking-wider text-gray-500 mb-1.5 block">
            Departure
          </Label>
          <Popover open={departureCalendarOpen} onOpenChange={setDepartureCalendarOpen}>
            <PopoverTrigger asChild>
              <Button
                variant="ghost"
                className={cn(
                  "h-12 w-full justify-start p-0 text-left font-normal hover:bg-transparent focus-visible:ring-0",
                  !departureDate && "text-gray-500"
                )}
              >
                <CalendarIcon className="mr-2 h-4 w-4 text-gray-400 shrink-0" />
                {departureDate ? (
                  <span className="text-base font-medium text-gray-900">
                    {format(departureDate, "dd MMM yyyy")}
                  </span>
                ) : (
                  <span className="text-base">Pick date</span>
                )}
              </Button>
            </PopoverTrigger>
            <PopoverContent className="w-auto p-0" align="start">
              <Calendar
                mode="single"
                selected={departureDate}
                onSelect={(date) => {
                  if (!date) return;
                  setDepartureDate(date);
                  setDepartureCalendarOpen(false);
                }}
                initialFocus
                disabled={isDepartureDateDisabled}
                modifiers={{ hasTrip: hasTripOnDate, soldOut: isSoldOutDate }}
                modifiersClassNames={{
                  hasTrip:
                    "relative after:content-[''] after:absolute after:bottom-1 after:left-1/2 after:-translate-x-1/2 after:h-1.5 after:w-1.5 after:rounded-full after:bg-teal-600",
                  soldOut:
                    "relative after:content-[''] after:absolute after:bottom-1 after:left-1/2 after:-translate-x-1/2 after:h-1.5 after:w-1.5 after:rounded-full after:bg-red-400",
                }}
              />
              {routeDatesLoading && (
                <div className="flex items-center gap-2 px-3 pb-2 text-xs text-slate-500">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  Checking trip availability…
                </div>
              )}
              {routeDatesLoaded && availableDepartureDates.size === 0 && soldOutDates.size === 0 && (
                <div className="px-3 pb-2 text-xs text-slate-500">
                  No upcoming trips are listed for this route.
                </div>
              )}
              {routeDatesLoaded && (availableDepartureDates.size > 0 || soldOutDates.size > 0) && (
                <div className="px-3 pb-2 text-xs text-gray-500 flex flex-wrap items-center gap-x-3 gap-y-1">
                  <span className="flex items-center gap-1.5">
                    <span className="inline-block h-1.5 w-1.5 rounded-full bg-teal-600" />
                    Days with available trips
                  </span>
                  {soldOutDates.size > 0 && (
                    <span className="flex items-center gap-1.5">
                      <span className="inline-block h-1.5 w-1.5 rounded-full bg-red-400" />
                      Sold out
                    </span>
                  )}
                </div>
              )}
            </PopoverContent>
          </Popover>
        </div>

        <div className="hidden lg:block w-px h-14 bg-gray-200 self-center" />

        {/* Return Date */}
        <div className="flex-1 min-w-0 px-0 lg:px-4 py-1">
          <div className="flex items-center justify-between mb-1.5">
            <Label className="text-xs font-semibold uppercase tracking-wider text-gray-500">
              Return
            </Label>
            <div className="flex items-center space-x-2">
              <Checkbox
                id="returnTrip"
                checked={isReturnTrip}
                onCheckedChange={(checked) => setIsReturnTrip(!!checked)}
                className="border-gray-300 data-[state=checked]:bg-gray-900 data-[state=checked]:border-gray-900"
              />
              <Label htmlFor="returnTrip" className="text-xs font-medium text-gray-500">
                Return
              </Label>
            </div>
          </div>
          <Popover open={returnCalendarOpen} onOpenChange={setReturnCalendarOpen}>
            <PopoverTrigger asChild>
              <Button
                variant="ghost"
                className={cn(
                  "h-12 w-full justify-start p-0 text-left font-normal hover:bg-transparent focus-visible:ring-0",
                  !returnDate && "text-gray-500",
                  !isReturnTrip && "opacity-50 cursor-not-allowed"
                )}
                disabled={!isReturnTrip}
              >
                <CalendarIcon className="mr-2 h-4 w-4 text-gray-400 shrink-0" />
                {returnDate ? (
                  <span className="text-base font-medium text-gray-900">
                    {format(returnDate, "dd MMM yyyy")}
                  </span>
                ) : (
                  <span className="text-base">Pick date</span>
                )}
              </Button>
            </PopoverTrigger>
            <PopoverContent className="w-auto p-0" align="start">
              <Calendar
                mode="single"
                selected={returnDate}
                onSelect={(date) => {
                  if (!date) return;
                  setReturnDate(date);
                  setReturnCalendarOpen(false);
                }}
                initialFocus
                disabled={isReturnDateDisabled}
                modifiers={{ hasTrip: hasReturnTripOnDate, soldOut: isReturnSoldOutDate }}
                modifiersClassNames={{
                  hasTrip:
                    "relative after:content-[''] after:absolute after:bottom-1 after:left-1/2 after:-translate-x-1/2 after:h-1.5 after:w-1.5 after:rounded-full after:bg-teal-600",
                  soldOut:
                    "relative after:content-[''] after:absolute after:bottom-1 after:left-1/2 after:-translate-x-1/2 after:h-1.5 after:w-1.5 after:rounded-full after:bg-red-500",
                }}
              />
              {returnRouteDatesLoading && (
                <div className="flex items-center gap-2 px-3 pb-2 text-xs text-slate-500">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  Checking return trip availability…
                </div>
              )}
              {returnRouteDatesLoaded && availableReturnDates.size === 0 && soldOutReturnDates.size === 0 && (
                <div className="px-3 pb-2 text-xs text-slate-500">
                  No upcoming return trips are listed for this route.
                </div>
              )}
              {returnRouteDatesLoaded && (availableReturnDates.size > 0 || soldOutReturnDates.size > 0) && (
                <div className="px-3 pb-2 text-xs text-gray-500 flex flex-wrap items-center gap-x-3 gap-y-1">
                  <span className="flex items-center gap-1.5">
                    <span className="inline-block h-1.5 w-1.5 rounded-full bg-teal-600" />
                    Days with available trips
                  </span>
                  {soldOutReturnDates.size > 0 && (
                    <span className="flex items-center gap-1.5">
                      <span className="inline-block h-1.5 w-1.5 rounded-full bg-red-500" />
                      Sold out
                    </span>
                  )}
                </div>
              )}
            </PopoverContent>
          </Popover>
        </div>

        <div className="hidden lg:block w-px h-14 bg-gray-200 self-center" />

        {/* Passengers */}
        <div className="px-0 lg:px-4 py-1 w-full lg:w-28">
          <Label className="text-xs font-semibold uppercase tracking-wider text-gray-500 mb-1.5 block">
            Passengers
          </Label>
          <Select value={totalSeats} onValueChange={setTotalSeats}>
            <SelectTrigger className="h-12 border-0 bg-transparent shadow-none p-0 text-base font-medium text-gray-900 focus:ring-0 [&>svg]:hidden">
              <div className="flex items-center gap-2 w-full">
                <Users className="w-4 h-4 text-gray-400 shrink-0" />
                <SelectValue placeholder="1" />
              </div>
            </SelectTrigger>
            <SelectContent>
              {[...Array(60)].map((_, i) => (
                <SelectItem key={i + 1} value={(i + 1).toString()}>
                  {i + 1}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        {/* Actions */}
        <div className="flex flex-col sm:flex-row lg:flex-col xl:flex-row gap-3 px-0 lg:pl-4 py-1 w-full lg:w-auto">
          {onHireBus && (
            <Button
              onClick={onHireBus}
              variant="outline"
              className="h-12 px-5 rounded-full border-gray-200 text-gray-700 hover:bg-gray-50 font-medium"
            >
              <Bus className="w-4 h-4 mr-2" />
              Hire a Coach
            </Button>
          )}
          <Button
            onClick={handleSearch}
            className="h-12 px-8 rounded-full bg-[#FFD700] hover:bg-[#e6c200] text-gray-900 font-medium border-0 shadow-sm"
          >
            Book Now
          </Button>
        </div>
      </div>

      {agentInfo && (
        <div className="mt-4 p-4 bg-amber-50 rounded-xl border border-amber-100">
          <p className="text-amber-800 text-sm">
            Booking as agent: <span className="font-semibold">{agentInfo.name}</span>
          </p>
        </div>
      )}
    </div>
  );
}
