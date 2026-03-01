#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const BASE_URL = "https://geocoding.geo.census.gov/geocoder";
const FETCH_TIMEOUT_MS = 30_000;
const MAX_BATCH_RECORDS = 10_000;
const MAX_CSV_BYTES = 5 * 1024 * 1024; // 5 MB

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function buildSearchParams(params: Record<string, string | undefined>): string {
  const sp = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== "") {
      sp.set(key, value);
    }
  }
  sp.set("format", "json");
  return sp.toString();
}

async function fetchJson(url: string): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) {
      const text = await response.text();
      throw new Error(`HTTP ${response.status}: ${text.slice(0, 500)}`);
    }
    return response.json();
  } finally {
    clearTimeout(timer);
  }
}

/** Escape a single CSV field per RFC 4180: wrap in double-quotes if the value
 *  contains a comma, double-quote, CR, or LF; double any embedded double-quotes.
 */
function csvField(value: string | number): string {
  const s = String(value);
  if (s.includes(",") || s.includes('"') || s.includes("\n") || s.includes("\r")) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

/** Convert an array of address objects to the CSV format expected by the batch endpoint.
 *  Format: UniqueID,Street,City,State,ZIP
 */
function addressesToCsv(
  addresses: Array<{
    id: string | number;
    street: string;
    city?: string;
    state?: string;
    zip?: string;
  }>
): string {
  return addresses
    .map((a) =>
      [a.id, a.street, a.city ?? "", a.state ?? "", a.zip ?? ""]
        .map(csvField)
        .join(",")
    )
    .join("\n");
}

/** Convert an array of coordinate objects to the CSV format expected by the batch coordinates endpoint.
 *  Format: UniqueID,Longitude(X),Latitude(Y)
 */
function coordinatesToCsv(
  coordinates: Array<{ id: string | number; x: number; y: number }>
): string {
  return coordinates
    .map((c) => `${c.id},${c.x},${c.y}`)
    .join("\n");
}

/** Validate that a CSV string does not exceed the 10,000-record batch limit. */
function validateCsvSize(csv: string): void {
  const count = csv.split("\n").filter((l) => l.trim() !== "").length;
  if (count > MAX_BATCH_RECORDS) {
    throw new Error(
      `Batch CSV exceeds the ${MAX_BATCH_RECORDS.toLocaleString()}-record limit (${count.toLocaleString()} rows found).`
    );
  }
}

/** POST multipart form data to the batch endpoint and return CSV text response */
async function batchPost(
  url: string,
  fileContent: string,
  fileFieldName: string,
  extraFields: Record<string, string>
): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const formData = new FormData();
    const blob = new Blob([fileContent], { type: "text/csv" });
    formData.append(fileFieldName, blob, "batch.csv");
    for (const [key, value] of Object.entries(extraFields)) {
      formData.append(key, value);
    }
    const response = await fetch(url, { method: "POST", body: formData, signal: controller.signal });
    if (!response.ok) {
      const text = await response.text();
      throw new Error(`HTTP ${response.status}: ${text.slice(0, 500)}`);
    }
    return response.text();
  } finally {
    clearTimeout(timer);
  }
}

function formatResult(data: unknown): string {
  return JSON.stringify(data, null, 2);
}

// ---------------------------------------------------------------------------
// MCP Server setup
// ---------------------------------------------------------------------------

const server = new McpServer({
  name: "census-geocoding-mcp",
  version: "1.0.0",
});

// ---------------------------------------------------------------------------
// Tool: list_benchmarks
// ---------------------------------------------------------------------------

server.tool(
  "list_benchmarks",
  "List all available benchmarks for the Census Geocoder. A benchmark references a version of the MAF/TIGER locator database (e.g. Public_AR_Current, Public_AR_Census2020).",
  {},
  async () => {
    const data = await fetchJson(`${BASE_URL}/benchmarks`);
    return { content: [{ type: "text", text: formatResult(data) }] };
  }
);

// ---------------------------------------------------------------------------
// Tool: list_vintages
// ---------------------------------------------------------------------------

server.tool(
  "list_vintages",
  "List all available vintages for a given benchmark. Vintages reference the Census geography version used for geoLookup (e.g. Current_Current, Census2020_Current). Required when using Find Geographies endpoints.",
  {
    benchmark: z
      .string()
      .max(50)
      .describe(
        'The benchmark name or numerical ID (e.g. "Public_AR_Current" or "4"). Use list_benchmarks to see available options.'
      ),
  },
  async ({ benchmark }) => {
    const data = await fetchJson(
      `${BASE_URL}/vintages?${buildSearchParams({ benchmark })}`
    );
    return { content: [{ type: "text", text: formatResult(data) }] };
  }
);

// ---------------------------------------------------------------------------
// Tool: geocode_oneline_address  (locations / onelineaddress)
// ---------------------------------------------------------------------------

server.tool(
  "geocode_oneline_address",
  "Geocode a single address provided as one line (e.g. '101 Marietta St, Atlanta, GA, 30303'). Returns matched address, interpolated coordinates, Tigerline ID, and address range components. Missing fields (city, state, ZIP) can be omitted or represented with commas.",
  {
    address: z
      .string()
      .max(200)
      .describe(
        "The full address on one line, comma-separated. Example: '4600 Silver Hill Rd, Washington, DC, 20233'"
      ),
    benchmark: z
      .string()
      .max(50)
      .optional()
      .describe(
        'Benchmark name or ID (default: "Public_AR_Current"). Use list_benchmarks for options.'
      ),
  },
  async ({ address, benchmark }) => {
    const qs = buildSearchParams({
      address,
      benchmark: benchmark ?? "Public_AR_Current",
    });
    const data = await fetchJson(`${BASE_URL}/locations/onelineaddress?${qs}`);
    return { content: [{ type: "text", text: formatResult(data) }] };
  }
);

// ---------------------------------------------------------------------------
// Tool: geocode_parsed_address  (locations / address)
// ---------------------------------------------------------------------------

server.tool(
  "geocode_parsed_address",
  "Geocode a single US (stateside) address with fields parsed into separate components. Returns matched address, interpolated coordinates, Tigerline ID, and address range components. At minimum, street and zip OR street, city, and state must be provided. Does NOT support Puerto Rico addresses with Urbanization/Municipio.",
  {
    street: z
      .string()
      .max(100)
      .describe("House number and street name, e.g. '101 Marietta St'"),
    city: z.string().max(100).optional().describe("City name"),
    state: z.string().max(10).optional().describe("2-letter state abbreviation"),
    zip: z.string().max(10).optional().describe("5-digit ZIP code"),
    benchmark: z
      .string()
      .max(50)
      .optional()
      .describe('Benchmark name or ID (default: "Public_AR_Current")'),
  },
  async ({ street, city, state, zip, benchmark }) => {
    const qs = buildSearchParams({
      street,
      city,
      state,
      zip,
      benchmark: benchmark ?? "Public_AR_Current",
    });
    const data = await fetchJson(`${BASE_URL}/locations/address?${qs}`);
    return { content: [{ type: "text", text: formatResult(data) }] };
  }
);

// ---------------------------------------------------------------------------
// Tool: geocode_pr_address  (locations / addressPR)
// ---------------------------------------------------------------------------

server.tool(
  "geocode_pr_address",
  "Geocode a single Puerto Rico address with support for Urbanization and Municipio fields. To submit a PR address without Urbanization, provide at minimum street + zip OR street + city + state. To submit with Urbanization, provide at minimum street + urb + municipio. State is always PR.",
  {
    street: z
      .string()
      .max(100)
      .describe("House number and street name, e.g. '1234 Main St'"),
    urb: z
      .string()
      .max(100)
      .optional()
      .describe("Urbanization name, e.g. 'Urb San Juan' or 'San Juan'"),
    city: z.string().max(100).optional().describe("City name"),
    municipio: z.string().max(100).optional().describe("Municipio name"),
    zip: z
      .string()
      .max(10)
      .optional()
      .describe("ZIP code (should begin with 006, 007, or 009)"),
    benchmark: z
      .string()
      .max(50)
      .optional()
      .describe('Benchmark name or ID (default: "Public_AR_Current")'),
  },
  async ({ street, urb, city, municipio, zip, benchmark }) => {
    const qs = buildSearchParams({
      street,
      urb,
      city,
      municipio,
      state: "PR",
      zip,
      benchmark: benchmark ?? "Public_AR_Current",
    });
    const data = await fetchJson(`${BASE_URL}/locations/addressPR?${qs}`);
    return { content: [{ type: "text", text: formatResult(data) }] };
  }
);

// ---------------------------------------------------------------------------
// Tool: find_geographies_oneline  (geographies / onelineaddress)
// ---------------------------------------------------------------------------

server.tool(
  "find_geographies_oneline",
  "Geocode a one-line address AND return associated Census geographies (States, Counties, Census Tracts, Census Blocks, Congressional Districts, County Subdivisions, Incorporated Places, State Legislative Districts, Urban Areas, Combined Statistical Areas, etc.). Requires a benchmark and vintage.",
  {
    address: z
      .string()
      .max(200)
      .describe(
        "Full address on one line, comma-separated. Example: '101 Marietta St, Atlanta, GA, 30303'"
      ),
    benchmark: z
      .string()
      .max(50)
      .optional()
      .describe('Benchmark name or ID (default: "Public_AR_Current")'),
    vintage: z
      .string()
      .max(50)
      .optional()
      .describe(
        'Vintage name or ID (default: "Current_Current"). Use list_vintages for options.'
      ),
    layers: z
      .string()
      .max(500)
      .optional()
      .describe(
        'Comma-delimited list of layer IDs or names to include. Use "all" for all layers. Defaults to standard set including State, County, Tract, Block, Congressional Districts, etc.'
      ),
  },
  async ({ address, benchmark, vintage, layers }) => {
    const qs = buildSearchParams({
      address,
      benchmark: benchmark ?? "Public_AR_Current",
      vintage: vintage ?? "Current_Current",
      layers,
    });
    const data = await fetchJson(
      `${BASE_URL}/geographies/onelineaddress?${qs}`
    );
    return { content: [{ type: "text", text: formatResult(data) }] };
  }
);

// ---------------------------------------------------------------------------
// Tool: find_geographies_parsed  (geographies / address)
// ---------------------------------------------------------------------------

server.tool(
  "find_geographies_parsed",
  "Geocode a parsed US (stateside) address AND return associated Census geographies. At minimum, street and zip OR street, city, and state must be provided. Does NOT support Puerto Rico Urbanization/Municipio.",
  {
    street: z.string().max(100).describe("House number and street name"),
    city: z.string().max(100).optional().describe("City name"),
    state: z.string().max(10).optional().describe("2-letter state abbreviation"),
    zip: z.string().max(10).optional().describe("5-digit ZIP code"),
    benchmark: z
      .string()
      .max(50)
      .optional()
      .describe('Benchmark name or ID (default: "Public_AR_Current")'),
    vintage: z
      .string()
      .max(50)
      .optional()
      .describe('Vintage name or ID (default: "Current_Current")'),
    layers: z
      .string()
      .max(500)
      .optional()
      .describe(
        'Comma-delimited list of layer IDs or names to include, or "all"'
      ),
  },
  async ({ street, city, state, zip, benchmark, vintage, layers }) => {
    const qs = buildSearchParams({
      street,
      city,
      state,
      zip,
      benchmark: benchmark ?? "Public_AR_Current",
      vintage: vintage ?? "Current_Current",
      layers,
    });
    const data = await fetchJson(`${BASE_URL}/geographies/address?${qs}`);
    return { content: [{ type: "text", text: formatResult(data) }] };
  }
);

// ---------------------------------------------------------------------------
// Tool: find_geographies_pr  (geographies / addressPR)
// ---------------------------------------------------------------------------

server.tool(
  "find_geographies_pr",
  "Geocode a Puerto Rico address AND return associated Census geographies including Urbanization and Municipio information. To submit without Urbanization, provide at minimum street + zip OR street + city + state. To submit with Urbanization, provide at minimum street + urb + municipio.",
  {
    street: z.string().max(100).describe("House number and street name"),
    urb: z.string().max(100).optional().describe("Urbanization name"),
    city: z.string().max(100).optional().describe("City name"),
    municipio: z.string().max(100).optional().describe("Municipio name"),
    zip: z
      .string()
      .max(10)
      .optional()
      .describe("ZIP code (should begin with 006, 007, or 009)"),
    benchmark: z
      .string()
      .max(50)
      .optional()
      .describe('Benchmark name or ID (default: "Public_AR_Current")'),
    vintage: z
      .string()
      .max(50)
      .optional()
      .describe('Vintage name or ID (default: "Current_Current")'),
    layers: z
      .string()
      .max(500)
      .optional()
      .describe(
        'Comma-delimited list of layer IDs or names to include, or "all"'
      ),
  },
  async ({ street, urb, city, municipio, zip, benchmark, vintage, layers }) => {
    const qs = buildSearchParams({
      street,
      urb,
      city,
      municipio,
      state: "PR",
      zip,
      benchmark: benchmark ?? "Public_AR_Current",
      vintage: vintage ?? "Current_Current",
      layers,
    });
    const data = await fetchJson(`${BASE_URL}/geographies/addressPR?${qs}`);
    return { content: [{ type: "text", text: formatResult(data) }] };
  }
);

// ---------------------------------------------------------------------------
// Tool: find_geographies_coordinates  (geographies / coordinates)
// ---------------------------------------------------------------------------

server.tool(
  "find_geographies_coordinates",
  "Look up Census geographies for a given longitude/latitude coordinate pair. Returns States, Counties, Census Tracts, Census Blocks, Congressional Districts, County Subdivisions, Incorporated Places, State Legislative Districts, Urban Areas, Combined Statistical Areas, and more.",
  {
    longitude: z
      .number()
      .min(-180)
      .max(180)
      .describe("Longitude (X) in decimal degrees, e.g. -84.39215"),
    latitude: z
      .number()
      .min(-90)
      .max(90)
      .describe("Latitude (Y) in decimal degrees, e.g. 33.75649"),
    benchmark: z
      .string()
      .max(50)
      .optional()
      .describe('Benchmark name or ID (default: "Public_AR_Current")'),
    vintage: z
      .string()
      .max(50)
      .optional()
      .describe('Vintage name or ID (default: "Current_Current")'),
    layers: z
      .string()
      .max(500)
      .optional()
      .describe(
        'Comma-delimited list of layer IDs or names to include, or "all"'
      ),
  },
  async ({ longitude, latitude, benchmark, vintage, layers }) => {
    const qs = buildSearchParams({
      x: String(longitude),
      y: String(latitude),
      benchmark: benchmark ?? "Public_AR_Current",
      vintage: vintage ?? "Current_Current",
      layers,
    });
    const data = await fetchJson(`${BASE_URL}/geographies/coordinates?${qs}`);
    return { content: [{ type: "text", text: formatResult(data) }] };
  }
);

// ---------------------------------------------------------------------------
// Tool: batch_geocode_locations  (locations / addressbatch)
// ---------------------------------------------------------------------------

server.tool(
  "batch_geocode_locations",
  "Batch geocode up to 10,000 addresses (locations only, no Census geographies). Provide addresses either as a raw CSV string or as a structured array. CSV format: UniqueID,Street,City,State,ZIP (all fields except UniqueID and Street are optional but must retain delimiter). Returns a CSV with: Record ID, Input Address, Match Indicator, Match Type, Output Address, Coordinates, Tigerline ID, Tigerline Side.",
  {
    csv_content: z
      .string()
      .max(5_242_880)
      .optional()
      .describe(
        "Raw CSV content. Each row: UniqueID,Street,City,State,ZIP. For PR addresses with Urbanization: UniqueID,Street,Municipio,State,ZIP,Urbanization. Takes precedence over the addresses array if both are provided."
      ),
    addresses: z
      .array(
        z.object({
          id: z.union([z.string(), z.number()]).describe("Unique record ID"),
          street: z.string().describe("Street address (required)"),
          city: z.string().optional(),
          state: z.string().optional(),
          zip: z.string().optional(),
        })
      )
      .optional()
      .describe(
        "Array of address objects to geocode. Ignored if csv_content is provided."
      ),
    benchmark: z
      .string()
      .max(50)
      .optional()
      .describe('Benchmark name or ID (default: "Public_AR_Current")'),
  },
  async ({ csv_content, addresses, benchmark }) => {
    let csvData: string;
    if (csv_content) {
      csvData = csv_content;
    } else if (addresses && addresses.length > 0) {
      csvData = addressesToCsv(addresses);
    } else {
      throw new Error(
        "Either csv_content or a non-empty addresses array must be provided."
      );
    }
    validateCsvSize(csvData);
    if (Buffer.byteLength(csvData, "utf8") > MAX_CSV_BYTES) {
      throw new Error("CSV content exceeds the 5 MB size limit.");
    }
    const result = await batchPost(
      `${BASE_URL}/locations/addressbatch`,
      csvData,
      "addressFile",
      { benchmark: benchmark ?? "Public_AR_Current" }
    );
    return { content: [{ type: "text", text: result }] };
  }
);

// ---------------------------------------------------------------------------
// Tool: batch_geocode_geographies  (geographies / addressbatch)
// ---------------------------------------------------------------------------

server.tool(
  "batch_geocode_geographies",
  "Batch geocode up to 10,000 addresses AND return associated Census geographies (State, County, Tract, Block Codes). Provide addresses as raw CSV or structured array. CSV format: UniqueID,Street,City,State,ZIP. Returns a CSV with: Record ID, Input Address, Match Indicator, Match Type, Output Address, Coordinates, Tigerline ID, Tigerline Side, State Code, County Code, Tract Code, Block Code.",
  {
    csv_content: z
      .string()
      .max(5_242_880)
      .optional()
      .describe(
        "Raw CSV content. Each row: UniqueID,Street,City,State,ZIP. For PR addresses with Urbanization: UniqueID,Street,Municipio,State,ZIP,Urbanization. Takes precedence over the addresses array."
      ),
    addresses: z
      .array(
        z.object({
          id: z.union([z.string(), z.number()]).describe("Unique record ID"),
          street: z.string().describe("Street address (required)"),
          city: z.string().optional(),
          state: z.string().optional(),
          zip: z.string().optional(),
        })
      )
      .optional()
      .describe("Array of address objects. Ignored if csv_content is provided."),
    benchmark: z
      .string()
      .max(50)
      .optional()
      .describe('Benchmark name or ID (default: "Public_AR_Current")'),
    vintage: z
      .string()
      .max(50)
      .optional()
      .describe('Vintage name or ID (default: "Current_Current")'),
  },
  async ({ csv_content, addresses, benchmark, vintage }) => {
    let csvData: string;
    if (csv_content) {
      csvData = csv_content;
    } else if (addresses && addresses.length > 0) {
      csvData = addressesToCsv(addresses);
    } else {
      throw new Error(
        "Either csv_content or a non-empty addresses array must be provided."
      );
    }
    validateCsvSize(csvData);
    if (Buffer.byteLength(csvData, "utf8") > MAX_CSV_BYTES) {
      throw new Error("CSV content exceeds the 5 MB size limit.");
    }
    const result = await batchPost(
      `${BASE_URL}/geographies/addressbatch`,
      csvData,
      "addressFile",
      {
        benchmark: benchmark ?? "Public_AR_Current",
        vintage: vintage ?? "Current_Current",
      }
    );
    return { content: [{ type: "text", text: result }] };
  }
);

// ---------------------------------------------------------------------------
// Tool: batch_geolookup_coordinates  (geographies / coordinatesbatch)
// ---------------------------------------------------------------------------

server.tool(
  "batch_geolookup_coordinates",
  "Batch look up Census geographies for up to 10,000 coordinate pairs (longitude/latitude). Provide coordinates as raw CSV or structured array. CSV format: UniqueID,Longitude(X),Latitude(Y). Returns State, County, Tract, and Block codes for each coordinate.",
  {
    csv_content: z
      .string()
      .max(5_242_880)
      .optional()
      .describe(
        "Raw CSV content. Each row: UniqueID,Longitude(X),Latitude(Y). Takes precedence over the coordinates array."
      ),
    coordinates: z
      .array(
        z.object({
          id: z.union([z.string(), z.number()]).describe("Unique record ID"),
          x: z.number().min(-180).max(180).describe("Longitude"),
          y: z.number().min(-90).max(90).describe("Latitude"),
        })
      )
      .optional()
      .describe(
        "Array of coordinate objects. Ignored if csv_content is provided."
      ),
    benchmark: z
      .string()
      .max(50)
      .optional()
      .describe('Benchmark name or ID (default: "Public_AR_Current")'),
    vintage: z
      .string()
      .max(50)
      .optional()
      .describe('Vintage name or ID (default: "Current_Current")'),
  },
  async ({ csv_content, coordinates, benchmark, vintage }) => {
    let csvData: string;
    if (csv_content) {
      csvData = csv_content;
    } else if (coordinates && coordinates.length > 0) {
      csvData = coordinatesToCsv(coordinates);
    } else {
      throw new Error(
        "Either csv_content or a non-empty coordinates array must be provided."
      );
    }
    validateCsvSize(csvData);
    if (Buffer.byteLength(csvData, "utf8") > MAX_CSV_BYTES) {
      throw new Error("CSV content exceeds the 5 MB size limit.");
    }
    const result = await batchPost(
      `${BASE_URL}/geographies/coordinatesbatch`,
      csvData,
      "coordinatesFile",
      {
        benchmark: benchmark ?? "Public_AR_Current",
        vintage: vintage ?? "Current_Current",
      }
    );
    return { content: [{ type: "text", text: result }] };
  }
);

// ---------------------------------------------------------------------------
// Start the server
// ---------------------------------------------------------------------------

const transport = new StdioServerTransport();
await server.connect(transport);
