// fetches an hourly forecast from open-meteo and boils it down into a compact
// text digest an LLM can reason about: pressure tendencies, where the low/high
// pressure lies relative to the place (from a ring of neighbor points),
// pressure system passages, front-like signals and daily extremes.
// no imports on purpose: keeps it runnable by plain node for local checks

export type Place = {
	latitude: number,
	longitude: number,
	timezone: string
};

export type PressureUnit = "mmHg" | "hPa";

// a single global model on purpose: open-meteo's default "best_match" stitches
// regional and global models together, which leaves fake pressure jumps of
// several hPa at the handover hour. ecmwf_ifs025 also covers all of eurasia
export const DEFAULT_MODEL = "ecmwf_ifs025";

const HPA_TO_MMHG = .75006;
const NEIGHBOR_DISTANCE_KM = 500;
const KM_PER_DEG = 111.2;

const CENTER_VARS = [
	"temperature_2m",
	"apparent_temperature",
	"dew_point_2m",
	"surface_pressure",
	"pressure_msl",
	"precipitation",
	"snowfall",
	"weather_code",
	"cloud_cover",
	"wind_speed_10m",
	"wind_direction_10m",
	"wind_gusts_10m"
] as const;

type CenterVar = typeof CENTER_VARS[number];
type Series = Record<CenterVar, number[]> & { time: string[] };

const COMPASS = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];
// unit vectors (east, north) for the 8 neighbor points, in COMPASS order
const RING = COMPASS.map((_, i) => {
	const a = i * Math.PI / 4;
	return [Math.sin(a), Math.cos(a)];
});

export const WMO: Record<number, string> = {
	0: "clear",
	1: "mainly clear",
	2: "partly cloudy",
	3: "overcast",
	45: "fog",
	48: "rime fog",
	51: "light drizzle",
	53: "drizzle",
	55: "heavy drizzle",
	56: "light freezing drizzle",
	57: "freezing drizzle",
	61: "light rain",
	63: "rain",
	65: "heavy rain",
	66: "light freezing rain",
	67: "freezing rain",
	71: "light snow",
	73: "snow",
	75: "heavy snow",
	77: "snow grains",
	80: "light showers",
	81: "showers",
	82: "heavy showers",
	85: "light snow showers",
	86: "snow showers",
	95: "thunderstorm",
	96: "thunderstorm with light hail",
	99: "thunderstorm with hail"
};

export const wmoCaption = (code: number) => WMO[code] ?? `WMO code ${code}`;

function compass(bearingDeg: number) {
	return COMPASS[Math.round((((bearingDeg % 360) + 360) % 360) / 45) % 8];
}

const round = (v: number, digits = 0) => {
	const m = 10 ** digits;
	return Math.round(v * m) / m;
};

const signed = (v: number, digits = 0) => (v > 0 ? "+" : "") + round(v, digits);

function finite(values: number[]) {
	return values.filter(v => Number.isFinite(v));
}

const sum = (values: number[]) => finite(values).reduce((a, b) => a + b, 0);
const max = (values: number[]) => Math.max(...finite(values));
const min = (values: number[]) => Math.min(...finite(values));

function api(params: Record<string, string>) {
	return `https://api.open-meteo.com/v1/forecast?${new URLSearchParams(params)}`;
}

function neighbors(place: Place) {
	const dLat = NEIGHBOR_DISTANCE_KM / KM_PER_DEG;
	const dLon = dLat / Math.max(.2, Math.cos(place.latitude * Math.PI / 180));
	return RING.map(([east, north]) => ({
		latitude: Math.max(-89, Math.min(89, place.latitude + north * dLat)),
		longitude: ((place.longitude + east * dLon + 540) % 360) - 180
	}));
}

export type Forecast = {
	center: Series,
	// pressure_msl of the 8 neighbors, in COMPASS order, aligned with center.time
	ring: number[][],
	utcOffsetSeconds: number
};

export async function fetchForecast(place: Place, model = DEFAULT_MODEL): Promise<Forecast> {
	const common = {
		models: model,
		timezone: place.timezone,
		forecast_days: "7",
		past_days: "1",
		wind_speed_unit: "kmh"
	};
	const ringPoints = neighbors(place);
	const [centerResponse, ringResponse] = await Promise.all([
		fetch(api({
			...common,
			latitude: String(place.latitude),
			longitude: String(place.longitude),
			hourly: CENTER_VARS.join(",")
		})),
		fetch(api({
			...common,
			latitude: ringPoints.map(p => p.latitude.toFixed(3)).join(","),
			longitude: ringPoints.map(p => p.longitude.toFixed(3)).join(","),
			hourly: "pressure_msl"
		}))
	]);
	if (!centerResponse.ok) throw new Error(`open-meteo ${centerResponse.status}: ${await centerResponse.text()}`);
	if (!ringResponse.ok) throw new Error(`open-meteo ring ${ringResponse.status}: ${await ringResponse.text()}`);

	const centerPayload: any = await centerResponse.json();
	const ringPayload: any[] = await ringResponse.json();
	const nums = (a: (number | null)[]) => a.map(v => v ?? NaN);

	const center = { time: centerPayload.hourly.time } as Series;
	for (const v of CENTER_VARS) center[v] = nums(centerPayload.hourly[v]);

	return {
		center,
		ring: ringPayload.map(r => nums(r.hourly.pressure_msl)),
		utcOffsetSeconds: centerPayload.utc_offset_seconds ?? 0
	};
}

// least squares plane through the center and the ring: returns where the
// pressure is lower ("low side") and how steep the field is, hPa per 500km
function pressureField(center: number, ring: number[]) {
	let gx = 0, gy = 0;
	for (let i = 0; i < 8; ++i) {
		gx += (ring[i] - center) * RING[i][0];
		gy += (ring[i] - center) * RING[i][1];
	}
	// sum of squared unit components over the ring is 4 per axis
	gx /= 4;
	gy /= 4;
	const strength = Math.hypot(gx, gy);
	if (!Number.isFinite(strength)) return null;
	const lowBearing = Math.atan2(-gx, -gy) * 180 / Math.PI;
	return { lowSide: compass(lowBearing), highSide: compass(lowBearing + 180), strength };
}

function weekday(localTime: string) {
	const [y, m, d] = localTime.slice(0, 10).split("-").map(Number);
	return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString("en", { weekday: "short", timeZone: "UTC" });
}

// "Tue 23.12 18:00"
function label(localTime: string, withHour = true) {
	const [, m, d] = localTime.slice(0, 10).split("-");
	return `${weekday(localTime)} ${d}.${m}` + (withHour ? ` ${localTime.slice(11, 16)}` : "");
}

export type Digest = {
	text: string,
	// the analyzed part without the raw timeline: compact enough to keep
	// around and show the LLM next time as "what the forecast said before"
	outlook: string,
	// what the plain fallback message needs
	days: DaySummary[],
	unit: PressureUnit,
	// local time label of the run, e.g. "Sat 19.12 14:00"
	now: string
};

type DaySummary = {
	date: string,
	label: string,
	weather: string,
	tMin: number,
	tMax: number,
	feelsMin: number,
	feelsMax: number,
	windMax: number,
	gustMax: number,
	precip: number,
	snowCm: number,
	pMin: number,
	pMax: number,
	// biggest pressure change within 3 hours, signed, in the chosen unit
	p3hMax: number
};

export function digest(forecast: Forecast, unit: PressureUnit, now = Date.now()): Digest {
	const { center: c, ring, utcOffsetSeconds } = forecast;
	const conv = unit === "mmHg" ? (hpa: number) => hpa * HPA_TO_MMHG : (hpa: number) => hpa;
	const n = c.time.length;

	const nowLocal = new Date(now + utcOffsetSeconds * 1000).toISOString().slice(0, 13) + ":00";
	let nowIx = c.time.findIndex(t => t >= nowLocal);
	if (nowIx < 0) nowIx = 0;

	// local (station level) pressure, what the body feels
	const p = c.surface_pressure.map(conv);
	const change = (ix: number, hours: number) =>
		ix - hours >= 0 ? p[ix] - p[ix - hours] : NaN;

	// --- daily ---
	const days: DaySummary[] = [];
	const today = nowLocal.slice(0, 10);
	for (const date of [...new Set(c.time.map(t => t.slice(0, 10)))]) {
		if (date < today) continue;
		const ix = c.time.flatMap((t, i) => t.startsWith(date) ? [i] : []);
		const pick = (v: CenterVar) => ix.map(i => c[v][i]);
		const changes3h = finite(ix.map(i => change(i, 3)));
		if (finite(pick("temperature_2m")).length === 0) continue;
		days.push({
			date,
			label: label(date + "T00:00", false),
			weather: wmoCaption(max(pick("weather_code"))),
			tMin: min(pick("temperature_2m")),
			tMax: max(pick("temperature_2m")),
			feelsMin: min(pick("apparent_temperature")),
			feelsMax: max(pick("apparent_temperature")),
			windMax: max(pick("wind_speed_10m")),
			gustMax: max(pick("wind_gusts_10m")),
			precip: sum(pick("precipitation")),
			snowCm: sum(pick("snowfall")),
			pMin: min(ix.map(i => p[i])),
			pMax: max(ix.map(i => p[i])),
			p3hMax: changes3h.reduce((a, b) => Math.abs(b) > Math.abs(a) ? b : a, 0)
		});
	}

	// --- pressure systems passing over: local extremes of the msl pressure ---
	const msl = c.pressure_msl;
	type Extreme = { i: number, isMin: boolean, prominence: number };
	const extremes: Extreme[] = [];
	const W = 18, PROMINENCE_HPA = 4;
	for (let i = Math.max(1, nowIx - 6); i < n - 6; ++i) {
		const window = finite(msl.slice(Math.max(0, i - W), i + W + 1));
		if (!Number.isFinite(msl[i]) || window.length < W) continue;
		// first hour of a plateau only
		const isMin = msl[i] === Math.min(...window) && msl[i - 1] !== msl[i];
		const isMax = msl[i] === Math.max(...window) && msl[i - 1] !== msl[i];
		if (!isMin && !isMax) continue;
		const before = finite(msl.slice(Math.max(0, i - 24), i));
		const after = finite(msl.slice(i + 1, i + 25));
		const prominence = isMin
			? Math.max(max(before), max(after)) - msl[i]
			: msl[i] - Math.min(min(before), min(after));
		if (prominence >= PROMINENCE_HPA) extremes.push({ i, isMin, prominence });
	}
	const systems = extremes
		.filter(e => !extremes.some(o => o !== e && o.isMin === e.isMin && Math.abs(o.i - e.i) < 12 &&
			(o.prominence > e.prominence || (o.prominence === e.prominence && o.i < e.i))))
		.map(({ i, isMin, prominence }) => {
			// where the system was a day before it arrives = where it comes from
			const ago = Math.max(0, i - 24);
			const field = pressureField(msl[ago], ring.map(r => r[ago]));
			const from = field
				? `; a day before, ${isMin ? `lower pressure lay to the ${field.lowSide}` : `higher pressure lay to the ${field.highSide}`}`
				: "";
			const hoursAway = i - nowIx;
			return `${label(c.time[i])} (${hoursAway >= 0 ? `in ~${hoursAway}h` : `${-hoursAway}h ago`}): ` +
				`${isMin ? "TROUGH/low passing" : "RIDGE/high peak"}, ${round(p[i])} ${unit} locally, ` +
				`${round(conv(prominence), 1)} ${unit} ${isMin ? "below" : "above"} the surrounding ±24h${from}`;
		});

	// --- air mass changes (front-like): compare 24h means before and after each
	// hour, which cancels out the day/night cycle that fools short windows ---
	const mean = (v: number[], from: number, to: number) => {
		const part = finite(v.slice(Math.max(0, from), Math.min(n, to)));
		return part.length >= 18 ? sum(part) / part.length : NaN;
	};
	type Front = { i: number, dDew: number, dT: number };
	const candidates: Front[] = [];
	for (let i = Math.max(12, nowIx - 6); i < n - 12; ++i) {
		const dDew = mean(c.dew_point_2m, i, i + 24) - mean(c.dew_point_2m, i - 24, i);
		const dT = mean(c.temperature_2m, i, i + 24) - mean(c.temperature_2m, i - 24, i);
		if (Math.abs(dDew) >= 5 && Math.sign(dDew) === Math.sign(dT)) candidates.push({ i, dDew, dT });
	}
	const fronts = candidates
		.sort((x, y) => Math.abs(y.dDew) - Math.abs(x.dDew))
		.filter((f, k, all) => !all.slice(0, k).some(g => Math.abs(g.i - f.i) < 36))
		.sort((x, y) => x.i - y.i)
		.map(f => {
			// pin the passage to the sharpest 3h dew point move within ±12h
			let at = f.i, best = 0;
			for (let j = Math.max(3, f.i - 12); j <= Math.min(n - 1, f.i + 12); ++j) {
				const step = c.dew_point_2m[j] - c.dew_point_2m[j - 3];
				if (Math.sign(step) === Math.sign(f.dDew) && Math.abs(step) > best) [at, best] = [j, Math.abs(step)];
			}
			const dir = (from: number, to: number) => {
				const e = sum(c.wind_speed_10m.slice(from, to).map((s, k) => -s * Math.sin(c.wind_direction_10m[from + k] * Math.PI / 180)));
				const nn = sum(c.wind_speed_10m.slice(from, to).map((s, k) => -s * Math.cos(c.wind_direction_10m[from + k] * Math.PI / 180)));
				// back to "wind from" convention
				return compass(Math.atan2(-e, -nn) * 180 / Math.PI);
			};
			const trough = msl[at] <= Math.min(...finite(msl.slice(Math.max(0, at - 6), at + 7))) + 1;
			return `around ${label(c.time[at])}: ${f.dDew < 0 ? "COLDER/DRIER" : "WARMER/MOISTER"} air mass arriving ` +
				`(next 24h vs previous 24h: dew point ${signed(f.dDew)}°C, temp ${signed(f.dT)}°C; ` +
				`prevailing wind ${dir(f.i - 24, f.i)}→${dir(f.i, f.i + 24)}${trough ? "; coincides with a pressure dip" : ""})`;
		});

	// --- 6-hourly synoptic timeline ---
	const timeline: string[] = [];
	for (let i = nowIx - (nowIx % 6); i < n; i += 6) {
		if (i < 0 || !Number.isFinite(p[i])) continue;
		const field = pressureField(msl[i], ring.map(r => r[i]));
		const precip6h = sum(c.precipitation.slice(i, i + 6));
		const gust6h = max(c.wind_gusts_10m.slice(i, i + 6));
		timeline.push([
			label(c.time[i]),
			`p ${round(p[i])} (${signed(change(i, 6), 1)}/6h)`,
			field ? `low to ${field.lowSide}, gradient ${round(conv(field.strength), 1)}/500km` : "",
			`${round(c.temperature_2m[i])}°C feels ${round(c.apparent_temperature[i])}`,
			`wind ${compass(c.wind_direction_10m[i])} ${round(c.wind_speed_10m[i])} gusts≤${round(gust6h)}`,
			precip6h >= .2 ? `precip ${round(precip6h, 1)}mm` : "",
			wmoCaption(c.weather_code[i])
		].filter(Boolean).join(" | "));
	}

	// --- headline pressure stats from now on ---
	const future = (from: number) => Array.from({ length: n - from }, (_, k) => from + k);
	let worst3h = { v: 0, i: nowIx }, worst24h = { v: 0, i: nowIx };
	for (const i of future(Math.max(nowIx, 3))) {
		const d3 = change(i, 3), d24 = change(i, 24);
		if (Math.abs(d3) > Math.abs(worst3h.v)) worst3h = { v: d3, i };
		if (i - 24 >= nowIx - 6 && Math.abs(d24) > Math.abs(worst24h.v)) worst24h = { v: d24, i };
	}

	const sensitivity = unit === "mmHg"
		? "for meteosensitive people: ≥2 mmHg per 3h is a noticeable swing, ≥4 strong; ≥6 mmHg per 24h noticeable, ≥10 strong"
		: "for meteosensitive people: ≥3 hPa per 3h is a noticeable swing, ≥5 strong; ≥8 hPa per 24h noticeable, ≥13 strong";

	const outlook = [
		"PRESSURE HEADLINES",
		`now ${round(p[nowIx])} ${unit}, last 24h ${signed(change(nowIx, 24), 1)}`,
		`fastest 3h change ahead: ${signed(worst3h.v, 1)} ending ${label(c.time[worst3h.i])}`,
		`largest 24h change ahead: ${signed(worst24h.v, 1)} ending ${label(c.time[worst24h.i])}`,
		"",
		"PRESSURE SYSTEMS PASSING (detected from the forecast at this point; low/high side from a ring of points ~500 km around)",
		...(systems.length ? systems : ["none pronounced"]),
		"",
		"AIR MASS CHANGES (front-like, heuristic; a sharp one usually means a front passage)",
		...(fronts.length ? fronts : ["none detected"]),
		"",
		"DAILY",
		...days.map(d =>
			`${d.label}: ${d.weather}; ${round(d.tMin)}..${round(d.tMax)}°C (feels ${round(d.feelsMin)}..${round(d.feelsMax)}); ` +
			`wind≤${round(d.windMax)} gusts≤${round(d.gustMax)} km/h; precip ${round(d.precip, 1)}mm` +
			`${d.snowCm >= .5 ? ` (snow ${round(d.snowCm)}cm)` : ""}; ` +
			`p ${round(d.pMin)}-${round(d.pMax)}, max 3h change ${signed(d.p3hMax, 1)}`
		)
	].join("\n");

	const text = [
		`Local time now: ${label(c.time[nowIx])}. Pressure is station-level, in ${unit}.`,
		`Reference thresholds ${sensitivity}.`,
		"",
		outlook,
		"",
		"6-HOURLY TIMELINE (p change over previous 6h; 'low to X' = side with lower pressure, bigger gradient = windier/more active)",
		...timeline
	].join("\n");

	return { text, outlook, days, unit, now: label(c.time[nowIx]) };
}

// plain message for when the LLM is unavailable
export function plainReport(d: Digest) {
	const swing = d.unit === "mmHg" ? 3 : 4;
	return d.days.map(day => {
		const flags = [
			Math.abs(day.p3hMax) >= swing ? `⚠️ pressure ${signed(day.p3hMax, 1)} ${d.unit}/3h` : "",
			day.gustMax >= 50 ? `💨 gusts ${round(day.gustMax)} km/h` : "",
			day.feelsMin <= -25 ? `🥶 feels ${round(day.feelsMin)}°C` : "",
			day.snowCm >= 5 ? `❄️ ${round(day.snowCm)}cm snow` : "",
			day.precip >= 15 ? `🌧 ${round(day.precip)}mm` : ""
		].filter(Boolean);
		return `${day.label}: ${day.weather}, ${round(day.tMin)}..${round(day.tMax)}°C` +
			(flags.length ? `\n   ${flags.join(", ")}` : "");
	}).join("\n");
}
