import type { Location } from "@/lib/eddm"

/**
 * Place search for the location field: addresses, businesses, landmarks, cities and ZIP codes.
 * It calls Photon (photon.komoot.io), a free search service on OpenStreetMap data. That public
 * server is sometimes down or never answers, so a request that fails or takes too long falls back
 * to the ArcGIS World Geocoding Service. The text the user types is sent to those services. A
 * production version would use the product's own geocoder.
 */
const ENDPOINT = "https://photon.komoot.io/api/"
/** Rough box around the contiguous United States; EDDM is a USPS service. */
const US_BOX = "-125,24,-66,50"
const FALLBACK =
  "https://geocode.arcgis.com/arcgis/rest/services/World/GeocodeServer"
/** How long Photon gets to answer before the fallback is used. */
const PHOTON_TIMEOUT = 2500
/** After a failure, Photon is skipped for this long, so each keystroke does not wait for it again. */
const PHOTON_RETRY_AFTER = 5 * 60_000
let photonDownUntil = 0

type PhotonFeature = {
  geometry: { coordinates: [number, number] }
  properties: {
    name?: string
    housenumber?: string
    street?: string
    city?: string
    county?: string
    state?: string
    postcode?: string
    countrycode?: string
    /** Kind of result: "house", "street", "locality", "district", "city", "county", "state", "other" */
    type?: string
  }
}

/** A 3 x 3 grid of ZIP codes around the place's own one. Placeholder, like the route shapes. */
function zipsAround(
  postcode: string | undefined,
  [lng, lat]: [number, number]
) {
  const base =
    Number.parseInt(postcode ?? "", 10) ||
    (Math.abs(Math.round(lat * 997 + lng * 131)) % 90000) + 10000
  const zip = (n: number) => String(Math.max(1, base + n)).padStart(5, "0")
  return [
    [zip(-4), zip(-3), zip(-2)],
    [zip(-1), zip(0), zip(1)],
    [zip(2), zip(3), zip(4)],
  ]
}

/** USPS abbreviations. The search service gives the state as a full name. */
const STATE_CODES: Record<string, string> = {
  Alabama: "AL",
  Alaska: "AK",
  Arizona: "AZ",
  Arkansas: "AR",
  California: "CA",
  Colorado: "CO",
  Connecticut: "CT",
  Delaware: "DE",
  "District of Columbia": "DC",
  Florida: "FL",
  Georgia: "GA",
  Hawaii: "HI",
  Idaho: "ID",
  Illinois: "IL",
  Indiana: "IN",
  Iowa: "IA",
  Kansas: "KS",
  Kentucky: "KY",
  Louisiana: "LA",
  Maine: "ME",
  Maryland: "MD",
  Massachusetts: "MA",
  Michigan: "MI",
  Minnesota: "MN",
  Mississippi: "MS",
  Missouri: "MO",
  Montana: "MT",
  Nebraska: "NE",
  Nevada: "NV",
  "New Hampshire": "NH",
  "New Jersey": "NJ",
  "New Mexico": "NM",
  "New York": "NY",
  "North Carolina": "NC",
  "North Dakota": "ND",
  Ohio: "OH",
  Oklahoma: "OK",
  Oregon: "OR",
  Pennsylvania: "PA",
  "Rhode Island": "RI",
  "South Carolina": "SC",
  "South Dakota": "SD",
  Tennessee: "TN",
  Texas: "TX",
  Utah: "UT",
  Vermont: "VT",
  Virginia: "VA",
  Washington: "WA",
  "West Virginia": "WV",
  Wisconsin: "WI",
  Wyoming: "WY",
}

function toLocation(f: PhotonFeature): Location {
  const p = f.properties
  const address = [p.housenumber, p.street].filter(Boolean).join(" ")
  // "NY", as in "Richmond, VA". An unknown name stays as it is.
  const state = p.state ? (STATE_CODES[p.state] ?? p.state) : undefined
  const title = p.name ?? (address || p.city || p.postcode || "Unnamed place")
  const detail = [
    p.name ? address : "",
    p.city !== title ? p.city : "",
    state,
    p.postcode,
  ]
    .filter(Boolean)
    .join(", ")
  // A result that is itself a city has no "city" field: its name is the city.
  const isArea = ["city", "locality", "district", "county"].includes(
    p.type ?? ""
  )
  const cityName =
    p.type === "state"
      ? undefined
      : (p.city ?? (isArea ? p.name : p.county) ?? p.name)
  const center = f.geometry.coordinates
  return {
    id: `place-${center[1].toFixed(5)},${center[0].toFixed(5)}`,
    label: title,
    detail,
    city: cityName ? [cityName, state].filter(Boolean).join(", ") : undefined,
    center,
    zips: zipsAround(p.postcode, center),
  }
}

/** True inside the rough box around the contiguous United States. */
export function inUnitedStates([lng, lat]: [number, number]) {
  const [west, south, east, north] = US_BOX.split(",").map(Number)
  return lng >= west && lng <= east && lat >= south && lat <= north
}

type ArcgisAttributes = {
  PlaceName?: string
  StAddr?: string
  /** In a reverse answer the street address is "Address". */
  Address?: string
  City?: string
  Subregion?: string
  Region?: string
  RegionAbbr?: string
  Postal?: string
  /** Kind of result: "PointAddress", "StreetName", "POI", "Locality", "Postal"... */
  Addr_type?: string
}

function arcgisToLocation(
  a: ArcgisAttributes,
  center: [number, number]
): Location {
  const address = a.StAddr || a.Address || ""
  const state =
    a.RegionAbbr || (a.Region ? (STATE_CODES[a.Region] ?? a.Region) : undefined)
  // An address result repeats the address as its place name.
  const name = a.PlaceName && a.PlaceName !== address ? a.PlaceName : ""
  const title =
    name ||
    address ||
    a.City ||
    a.Postal ||
    a.Subregion ||
    a.Region ||
    "Unnamed place"
  const detail = [
    name ? address : "",
    a.City !== title ? a.City : "",
    state !== title ? state : "",
    a.Postal !== title ? a.Postal : "",
  ]
    .filter(Boolean)
    .join(", ")
  const cityName = a.City || a.Subregion
  return {
    id: `place-${center[1].toFixed(5)},${center[0].toFixed(5)}`,
    label: title,
    detail,
    city: cityName ? [cityName, state].filter(Boolean).join(", ") : undefined,
    center,
    zips: zipsAround(a.Postal, center),
  }
}

/** Photon, unless it failed a moment ago. Throws when it fails or does not answer in time. */
async function photon(
  url: string,
  signal?: AbortSignal
): Promise<PhotonFeature[]> {
  if (Date.now() < photonDownUntil) throw new Error("Photon is not answering")
  const timeout = AbortSignal.timeout(PHOTON_TIMEOUT)
  try {
    const response = await fetch(url, {
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    })
    if (!response.ok) throw new Error(`Place search failed: ${response.status}`)
    const data = (await response.json()) as { features: PhotonFeature[] }
    return data.features.filter((f) => f.properties.countrycode === "US")
  } catch (error) {
    // A search the user typed over is not a failure of the service.
    if (!signal?.aborted) photonDownUntil = Date.now() + PHOTON_RETRY_AFTER
    throw error
  }
}

async function arcgis<T>(
  path: string,
  params: Record<string, string>,
  signal?: AbortSignal
): Promise<T> {
  const response = await fetch(
    `${FALLBACK}/${path}?${new URLSearchParams({ f: "json", ...params })}`,
    { signal }
  )
  if (!response.ok) throw new Error(`Place search failed: ${response.status}`)
  const data = (await response.json()) as T & { error?: { message?: string } }
  // ArcGIS reports its errors in a 200 answer.
  if (data.error)
    throw new Error(
      `Place search failed: ${data.error.message ?? "unknown error"}`
    )
  return data
}

/**
 * The place at a point, for "Use my current location": the nearest address the search service
 * knows, at the user's own position. Without an answer, the place is just "Your location".
 */
export async function placeAt(center: [number, number]): Promise<Location> {
  const id = `place-${center[1].toFixed(5)},${center[0].toFixed(5)}`
  const near = await photon(
    `${ENDPOINT.replace("/api/", "/reverse")}?lon=${center[0]}&lat=${center[1]}&lang=en`
  )
    .then((features) => features[0] && toLocation(features[0]))
    .catch(() =>
      arcgis<{ address?: ArcgisAttributes & { CountryCode?: string } }>(
        "reverseGeocode",
        {
          location: `${center[0]},${center[1]}`,
        }
      )
        .then((data) =>
          data.address?.CountryCode === "USA"
            ? arcgisToLocation(data.address, center)
            : undefined
        )
        .catch(() => undefined)
    )
  if (near) return { ...near, id, center }
  return {
    id,
    label: "Your location",
    center,
    zips: zipsAround(undefined, center),
  }
}

export async function searchPlaces(
  query: string,
  signal: AbortSignal
): Promise<Location[]> {
  const url = `${ENDPOINT}?q=${encodeURIComponent(query)}&limit=8&lang=en&bbox=${US_BOX}`
  const places = await photon(url, signal)
    .then((features) => features.map(toLocation))
    .catch(async () => {
      signal.throwIfAborted()
      const data = await arcgis<{
        candidates: {
          location: { x: number; y: number }
          attributes: ArcgisAttributes
        }[]
      }>(
        "findAddressCandidates",
        {
          singleLine: query,
          countryCode: "USA",
          searchExtent: US_BOX,
          maxLocations: "8",
          outFields:
            "PlaceName,StAddr,City,Subregion,Region,RegionAbbr,Postal,Addr_type",
        },
        signal
      )
      return data.candidates.map((c) =>
        arcgisToLocation(c.attributes, [c.location.x, c.location.y])
      )
    })
  const seen = new Set<string>()
  return places
    .filter((place) => {
      const key = `${place.label}|${place.detail}`
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
    .slice(0, 6)
}
