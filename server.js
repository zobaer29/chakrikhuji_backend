require("dotenv").config();
const { MongoClient, ServerApiVersion, ObjectId } = require("mongodb");
const express = require("express");
const cors = require("cors");

const app = express();
const port = process.env.PORT || 5000;

const allowedOrigins = (process.env.FRONTEND_URL || "http://localhost:3000")
  .split(",")
  .map((o) => o.trim())
  .filter(Boolean);

app.use(
  cors({
    origin: (origin, callback) => {
      if (!origin || allowedOrigins.includes(origin)) {
        return callback(null, true);
      }
      return callback(new Error("Not allowed by CORS"));
    },
    credentials: true,
  }),
);
app.use(express.json());

const uri = process.env.MONGOURL;
if (!uri) {
  console.error("MONGOURL is not set in .env");
  process.exit(1);
}

const client = new MongoClient(uri, {
  // Avoid TLS 1.3 post-quantum ClientHello hangs on OpenSSL 3.5+ / Node 26 with Atlas.
  ecdhCurve: "X25519:P-256:P-384",
  serverApi: {
    version: ServerApiVersion.v1,
    strict: true,
    deprecationErrors: true,
  },
});

const ALLOWED_STATUSES = ["Active", "Draft", "Paused"];
const DEFAULT_WEIGHTS = {
  skills: 40,
  experience: 30,
  domainFit: 20,
  communication: 10,
};
const DEFAULT_FILTERS = {
  minExperienceYears: 0,
  workAuthorization: "Bangladesh / Remote",
  portfolioRequired: false,
  educationFloor: "Not restricted",
  excludeKeywords: "None configured",
};

function todayISO() {
  return new Date().toISOString().slice(0, 10);
}

function defaultClosingDate() {
  const d = new Date();
  d.setDate(d.getDate() + 30);
  return d.toISOString().slice(0, 10);
}

function normalizeSkills(value) {
  const list = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? value.split(",")
      : [];
  const seen = new Set();
  const result = [];
  for (const item of list) {
    const cleaned = String(item ?? "").trim();
    if (cleaned && !seen.has(cleaned.toLowerCase())) {
      seen.add(cleaned.toLowerCase());
      result.push(cleaned);
    }
  }
  return result;
}

function validateWeights(weights) {
  if (!weights || typeof weights !== "object" || Array.isArray(weights)) {
    return { error: "weights must be an object." };
  }
  const normalized = {};
  let total = 0;
  for (const key of ["skills", "experience", "domainFit", "communication"]) {
    const num = Number(weights[key]);
    if (!Number.isFinite(num) || num < 0 || num > 100) {
      return { error: `weights.${key} must be a number between 0 and 100.` };
    }
    normalized[key] = num;
    total += num;
  }
  if (Math.round(total) !== 100) {
    return { error: `weights must total 100 (got ${total}).` };
  }
  return { value: normalized };
}

function normalizeFilters(raw, base = DEFAULT_FILTERS) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ...base };
  }
  return {
    minExperienceYears: Math.max(
      0,
      Math.min(
        30,
        raw.minExperienceYears !== undefined
          ? Number(raw.minExperienceYears) || 0
          : base.minExperienceYears,
      ),
    ),
    workAuthorization:
      typeof raw.workAuthorization === "string"
        ? raw.workAuthorization.trim() || base.workAuthorization
        : base.workAuthorization,
    portfolioRequired:
      typeof raw.portfolioRequired === "boolean"
        ? raw.portfolioRequired
        : base.portfolioRequired,
    educationFloor:
      typeof raw.educationFloor === "string"
        ? raw.educationFloor.trim() || base.educationFloor
        : base.educationFloor,
    excludeKeywords:
      typeof raw.excludeKeywords === "string"
        ? raw.excludeKeywords.trim() || "None configured"
        : base.excludeKeywords,
  };
}

function serializeJob(doc) {
  if (!doc) return null;
  const { _id, ...rest } = doc;
  return { _id, id: _id.toString(), ...rest };
}

function buildNewJobDoc(body) {
  const title = typeof body?.title === "string" ? body.title.trim() : "";
  if (!title) {
    return { error: "Job title is required." };
  }

  const status = body?.status ?? "Active";
  if (!ALLOWED_STATUSES.includes(status)) {
    return { error: `Invalid status. Allowed: ${ALLOWED_STATUSES.join(", ")}.` };
  }

  const shortlistRaw =
    body?.shortlistLimit !== undefined ? Number(body.shortlistLimit) : 5;
  if (!Number.isFinite(shortlistRaw) || shortlistRaw < 1 || shortlistRaw > 50) {
    return { error: "shortlistLimit must be a number between 1 and 50." };
  }

  const weightsCheck = validateWeights(body?.weights ?? DEFAULT_WEIGHTS);
  if (weightsCheck.error) {
    return { error: weightsCheck.error };
  }

  const now = new Date().toISOString();
  const doc = {
    title,
    department:
      typeof body?.department === "string" && body.department.trim()
        ? body.department.trim()
        : "Engineering",
    location:
      typeof body?.location === "string" && body.location.trim()
        ? body.location.trim()
        : "Dhaka · Hybrid",
    employmentType:
      typeof body?.employmentType === "string" && body.employmentType.trim()
        ? body.employmentType.trim()
        : "Full-time",
    salaryRange:
      typeof body?.salaryRange === "string" ? body.salaryRange.trim() : "",
    status,
    postedDate:
      typeof body?.postedDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(body.postedDate)
        ? body.postedDate
        : todayISO(),
    closingDate:
      typeof body?.closingDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(body.closingDate)
        ? body.closingDate
        : defaultClosingDate(),
    shortlistLimit: Math.round(shortlistRaw),
    criteriaVersion:
      typeof body?.criteriaVersion === "string" && /^v\d+\.\d+$/.test(body.criteriaVersion)
        ? body.criteriaVersion
        : "v1.0",
    summary:
      typeof body?.summary === "string" && body.summary.trim()
        ? body.summary.trim()
        : "Role description draft created in company workspace.",
    requiredSkills: normalizeSkills(body?.requiredSkills),
    preferredSkills: normalizeSkills(body?.preferredSkills),
    filters: normalizeFilters(body?.filters, DEFAULT_FILTERS),
    weights: weightsCheck.value,
    companyId:
      typeof body?.companyId === "string" && body.companyId.trim()
        ? body.companyId.trim()
        : null,
    companyName:
      typeof body?.companyName === "string" && body.companyName.trim()
        ? body.companyName.trim()
        : null,
    createdBy:
      typeof body?.createdBy === "string" && body.createdBy.trim()
        ? body.createdBy.trim()
        : null,
    createdAt: now,
    updatedAt: now,
  };

  return { doc };
}

function buildJobUpdateDoc(body, existing) {
  const updates = {};

  if (body.title !== undefined) {
    const title = typeof body.title === "string" ? body.title.trim() : "";
    if (!title) return { error: "Job title cannot be empty." };
    updates.title = title;
  }

  for (const field of ["department", "location", "employmentType", "salaryRange", "summary"]) {
    if (body[field] !== undefined) {
      if (typeof body[field] !== "string") {
        return { error: `${field} must be a string.` };
      }
      updates[field] = body[field].trim();
    }
  }

  if (body.status !== undefined) {
    if (!ALLOWED_STATUSES.includes(body.status)) {
      return { error: `Invalid status. Allowed: ${ALLOWED_STATUSES.join(", ")}.` };
    }
    updates.status = body.status;
  }

  if (body.closingDate !== undefined) {
    if (typeof body.closingDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(body.closingDate)) {
      return { error: "closingDate must be in YYYY-MM-DD format." };
    }
    updates.closingDate = body.closingDate;
  }

  if (body.shortlistLimit !== undefined) {
    const n = Number(body.shortlistLimit);
    if (!Number.isFinite(n) || n < 1 || n > 50) {
      return { error: "shortlistLimit must be a number between 1 and 50." };
    }
    updates.shortlistLimit = Math.round(n);
  }

  if (body.criteriaVersion !== undefined) {
    if (typeof body.criteriaVersion !== "string" || !/^v\d+\.\d+$/.test(body.criteriaVersion)) {
      return { error: "criteriaVersion must match format vX.Y (e.g. v1.1)." };
    }
    updates.criteriaVersion = body.criteriaVersion;
  }

  if (body.requiredSkills !== undefined) {
    updates.requiredSkills = normalizeSkills(body.requiredSkills);
  }

  if (body.preferredSkills !== undefined) {
    updates.preferredSkills = normalizeSkills(body.preferredSkills);
  }

  if (body.filters !== undefined) {
    updates.filters = normalizeFilters(body.filters, existing?.filters ?? DEFAULT_FILTERS);
  }

  if (body.weights !== undefined) {
    const weightsCheck = validateWeights(body.weights);
    if (weightsCheck.error) return { error: weightsCheck.error };
    updates.weights = weightsCheck.value;
  }

  updates.updatedAt = new Date().toISOString();
  return { updates };
}

// Root health check
app.get("/", (req, res) => {
  res.json({ ok: true, service: "chakrikhuji-backend" });
});

async function run() {
  await client.connect();
  const db = client.db("chakrikhuji");
  const JobCollection = db.collection("jobpost");

  // Ping check
  await client.db("admin").command({ ping: 1 });
  console.log("MongoDB connected ✔");

  // List job posts
  app.get("/jobpost", async (req, res) => {
    try {
      const filter = {};
      if (typeof req.query.companyId === "string" && req.query.companyId.trim()) {
        filter.companyId = req.query.companyId.trim();
      }
      if (typeof req.query.status === "string" && ALLOWED_STATUSES.includes(req.query.status)) {
        filter.status = req.query.status;
      }
      const docs = await JobCollection.find(filter)
        .sort({ createdAt: -1, _id: -1 })
        .toArray();
      return res.json(docs.map(serializeJob));
    } catch (error) {
      console.error("GET /jobpost failed:", error);
      return res.status(500).json({ error: "Failed to fetch job posts." });
    }
  });

  // Get single job post
  app.get("/jobpost/:id", async (req, res) => {
    try {
      if (!ObjectId.isValid(req.params.id)) {
        return res.status(400).json({ error: "Invalid job ID." });
      }
      const doc = await JobCollection.findOne({ _id: new ObjectId(req.params.id) });
      if (!doc) {
        return res.status(404).json({ error: "Job post not found." });
      }
      return res.json(serializeJob(doc));
    } catch (error) {
      console.error("GET /jobpost/:id failed:", error);
      return res.status(500).json({ error: "Failed to fetch job post." });
    }
  });

  // Create job post
  app.post("/jobpost", async (req, res) => {
    try {
      const { doc, error } = buildNewJobDoc(req.body);
      if (error) {
        return res.status(400).json({ error });
      }
      const result = await JobCollection.insertOne(doc);
      return res.status(201).json(serializeJob({ _id: result.insertedId, ...doc }));
    } catch (error) {
      console.error("POST /jobpost failed:", error);
      return res.status(500).json({ error: "Failed to create job post." });
    }
  });

  // Update job post (status, skills, filters, criteria weights & version)
  app.patch("/jobpost/:id", async (req, res) => {
    try {
      if (!ObjectId.isValid(req.params.id)) {
        return res.status(400).json({ error: "Invalid job ID." });
      }
      const _id = new ObjectId(req.params.id);
      const existing = await JobCollection.findOne({ _id });
      if (!existing) {
        return res.status(404).json({ error: "Job post not found." });
      }
      if (
        typeof req.body?.companyId === "string" &&
        existing.companyId &&
        req.body.companyId !== existing.companyId
      ) {
        return res.status(403).json({ error: "Forbidden." });
      }

      const { updates, error } = buildJobUpdateDoc(req.body ?? {}, existing);
      if (error) {
        return res.status(400).json({ error });
      }

      await JobCollection.updateOne({ _id }, { $set: updates });
      const updated = await JobCollection.findOne({ _id });
      return res.json(serializeJob(updated));
    } catch (error) {
      console.error("PATCH /jobpost/:id failed:", error);
      return res.status(500).json({ error: "Failed to update job post." });
    }
  });

  // Delete job post
  app.delete("/jobpost/:id", async (req, res) => {
    try {
      if (!ObjectId.isValid(req.params.id)) {
        return res.status(400).json({ error: "Invalid job ID." });
      }
      const _id = new ObjectId(req.params.id);
      const existing = await JobCollection.findOne({ _id });
      if (!existing) {
        return res.status(404).json({ error: "Job post not found." });
      }
      if (
        typeof req.query.companyId === "string" &&
        existing.companyId &&
        req.query.companyId !== existing.companyId
      ) {
        return res.status(403).json({ error: "Forbidden." });
      }
      await JobCollection.deleteOne({ _id });
      return res.json({ deleted: true, id: req.params.id });
    } catch (error) {
      console.error("DELETE /jobpost/:id failed:", error);
      return res.status(500).json({ error: "Failed to delete job post." });
    }
  });

  app.listen(port, () => {
    console.log(`Server running on port ${port}`);
  });
}

run().catch((error) => {
  console.error("Failed to start server:", error);
  process.exit(1);
});