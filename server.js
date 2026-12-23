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
app.use(express.json({ limit: "2mb" }));

// Optional internal key verification when BACKEND_INTERNAL_KEY is configured.
if (process.env.BACKEND_INTERNAL_KEY) {
  app.use((req, res, next) => {
    if (req.path === "/") return next();
    if (req.get("x-internal-key") !== process.env.BACKEND_INTERNAL_KEY) {
      return res.status(401).json({ error: "Unauthorized." });
    }
    return next();
  });
}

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

const ALLOWED_JOB_STATUSES = ["Active", "Draft", "Paused"];
const ALLOWED_CANDIDATE_STAGES = ["New", "In Review", "Shortlisted", "Interview", "Rejected"];
const ALLOWED_TEAM_ROLES = ["Admin", "Recruiter", "Hiring Manager", "Reviewer"];
const ALLOWED_ROADMAP_STATUSES = ["Not Started", "In Progress", "Completed"];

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

const DEFAULT_COMPANY_PROFILE = {
  name: "",
  slug: "",
  industry: "",
  size: "",
  website: "",
  location: "",
  contactEmail: "",
  description: "",
  brandTagline: "",
};

const DEFAULT_RETENTION = {
  candidateCvDays: 180,
  rejectedAutoArchiveDays: 90,
  auditLogYears: 3,
  autoRedactDemographics: true,
  requireOverrideReason: true,
  enableBoundaryBuffer: true,
  boundaryBufferMargin: 4,
  humanApprovalForEmails: true,
  humanApprovalForStageUpdates: true,
};

const DEFAULT_SEEKER_PROFILE = {
  fullName: "",
  headline: "",
  email: "",
  phone: "",
  location: "",
  preferredArrangement: "Hybrid",
  targetRole: "",
  salaryExpectation: "",
  yearsExperience: 0,
  portfolioUrl: "",
  githubUrl: "",
  summary: "",
  skills: [],
  experience: [],
};

const DEFAULT_SEEKER_PREFERENCES = {
  emailJobAlerts: true,
  applicationStatusUpdates: true,
  weeklyRoadmapDigest: false,
  consentCvParsing: true,
  consentSkillGapAnalysis: true,
  consentFairnessMatching: true,
  allowProfileDiscovery: false,
  shareAnonymousAggregates: true,
};

function todayISO() {
  return new Date().toISOString().slice(0, 10);
}

function nowTimestamp() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
}

function nowTime() {
  return nowTimestamp().slice(11, 16);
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

function serializeDoc(doc) {
  if (!doc) return null;
  const { _id, ...rest } = doc;
  return { _id, id: _id.toString(), ...rest };
}

function getIdentity(req) {
  return {
    userId: (req.get("x-user-id") || req.body?.companyId || req.query?.companyId || "").trim(),
    userName: (req.get("x-user-name") || "").trim(),
    userEmail: (req.get("x-user-email") || "").trim(),
    companyName: (req.get("x-company-name") || "").trim(),
  };
}

function computeSkillMatch(job, seekerSkills = []) {
  const required = Array.isArray(job?.requiredSkills) ? job.requiredSkills : [];
  const preferred = Array.isArray(job?.preferredSkills) ? job.preferredSkills : [];
  const normSeeker = new Set(seekerSkills.map((s) => String(s).trim().toLowerCase()));
  const matchedSkills = required.filter((s) => normSeeker.has(s.toLowerCase()));
  const missingSkills = required.filter((s) => !normSeeker.has(s.toLowerCase()));
  const matchedPreferred = preferred.filter((s) => normSeeker.has(s.toLowerCase()));

  let matchScore = 50;
  if (required.length > 0) {
    const reqScore = (matchedSkills.length / required.length) * 80;
    const prefScore = preferred.length > 0 ? (matchedPreferred.length / preferred.length) * 20 : 20;
    matchScore = Math.round(reqScore + prefScore);
  } else if (seekerSkills.length > 0) {
    matchScore = 70;
  }

  return { matchScore, matchedSkills, missingSkills };
}

function mapCompanyStageToSeekerStage(stage) {
  if (stage === "New" || stage === "In Review") return "In Review";
  if (stage === "Shortlisted") return "Shortlisted";
  if (stage === "Interview") return "Interview";
  if (stage === "Rejected") return "Closed";
  return "Applied";
}

function buildNewJobDoc(body) {
  const title = typeof body?.title === "string" ? body.title.trim() : "";
  if (!title) {
    return { error: "Job title is required." };
  }

  const status = body?.status ?? "Active";
  if (!ALLOWED_JOB_STATUSES.includes(status)) {
    return { error: `Invalid status. Allowed: ${ALLOWED_JOB_STATUSES.join(", ")}.` };
  }

  const shortlistRaw = body?.shortlistLimit !== undefined ? Number(body.shortlistLimit) : 5;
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
    salaryRange: typeof body?.salaryRange === "string" ? body.salaryRange.trim() : "",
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
    if (!ALLOWED_JOB_STATUSES.includes(body.status)) {
      return { error: `Invalid status. Allowed: ${ALLOWED_JOB_STATUSES.join(", ")}.` };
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

function formatCandidateDoc(doc) {
  return {
    id: doc._id.toString(),
    _id: doc._id,
    name: doc.seekerName || doc.name || "Candidate",
    email: doc.seekerEmail || doc.email || "",
    jobId: doc.jobId,
    stage: doc.stage || "New",
    matchScore: typeof doc.matchScore === "number" ? doc.matchScore : 0,
    boundaryFlag: Boolean(doc.boundaryFlag),
    experienceYears: Number(doc.experienceYears) || 0,
    source: doc.source || "Direct Application",
    cvFile: doc.cvFile || "",
    fileFormat: doc.fileFormat || "PDF",
    uploadedAt: doc.uploadedAt || doc.appliedDate || todayISO(),
    parsingStatus: doc.parsingStatus || "Parsed",
    parsingNote: doc.parsingNote || "",
    location: doc.location || "",
    matchedSkills: Array.isArray(doc.matchedSkills) ? doc.matchedSkills : [],
    missingSkills: Array.isArray(doc.missingSkills) ? doc.missingSkills : [],
    evidenceSnippets: Array.isArray(doc.evidenceSnippets) ? doc.evidenceSnippets : [],
    tags: Array.isArray(doc.tags) ? doc.tags : [],
    scores: doc.scores || { skills: 3, experience: 3, domainFit: 3, communication: 3 },
    notes: Array.isArray(doc.notes) ? doc.notes : [],
    seekerId: doc.seekerId || null,
    companyId: doc.companyId || null,
  };
}

function formatSeekerJob(doc, savedSet, appliedSet, seekerSkills) {
  const { matchScore, matchedSkills, missingSkills } = computeSkillMatch(doc, seekerSkills);
  const arrangement = /remote/i.test(doc.location || "")
    ? "Remote"
    : /on[- ]?site/i.test(doc.location || "")
      ? "On-site"
      : "Hybrid";
  const jobId = doc._id.toString();

  const whyItFits = [];
  if (matchedSkills.length > 0) {
    whyItFits.push(`Matches ${matchedSkills.length} required skill(s): ${matchedSkills.join(", ")}.`);
  }
  if (doc.employmentType) {
    whyItFits.push(`${doc.employmentType} role in ${doc.department || "General"}.`);
  }
  if (doc.salaryRange) {
    whyItFits.push(`Listed compensation: ${doc.salaryRange}.`);
  }
  if (whyItFits.length === 0) {
    whyItFits.push("Add skills to your profile to unlock personalized fit explanations.");
  }

  return {
    id: jobId,
    _id: doc._id,
    title: doc.title,
    company: doc.companyName || "Employer",
    companyId: doc.companyId || null,
    location: doc.location || "",
    arrangement,
    salaryRange: doc.salaryRange || "",
    postedAt: doc.postedDate || todayISO(),
    matchScore,
    requiredSkills: doc.requiredSkills || [],
    preferredSkills: doc.preferredSkills || [],
    gaps: missingSkills,
    whyItFits,
    jdText: doc.summary || "",
    saved: savedSet.has(jobId),
    applied: appliedSet.has(jobId),
    criteriaVersion: doc.criteriaVersion || "v1.0",
  };
}

// Root health check
app.get("/", (req, res) => {
  res.json({ ok: true, service: "chakrikhuji-backend" });
});

async function run() {
  await client.connect();
  const db = client.db("chakrikhuji");

  const JobCollection = db.collection("jobpost");
  const CompanySettingsCollection = db.collection("company_settings");
  const CompanyTeamCollection = db.collection("company_team");
  const ApplicationsCollection = db.collection("applications");
  const BatchesCollection = db.collection("company_batches");
  const ApprovalsCollection = db.collection("company_approvals");
  const AuditLogsCollection = db.collection("company_audit_logs");
  const SeekerProfilesCollection = db.collection("seeker_profiles");
  const SeekerCvsCollection = db.collection("seeker_cvs");
  const SeekerSavedJobsCollection = db.collection("seeker_saved_jobs");
  const SeekerRoadmapCollection = db.collection("seeker_roadmap");
  const SeekerRemindersCollection = db.collection("seeker_reminders");
  const SeekerBulletsCollection = db.collection("seeker_bullet_suggestions");
  const MessagesCollection = db.collection("workspace_messages");

  await client.db("admin").command({ ping: 1 });
  console.log("MongoDB connected ✔");

  async function writeAudit(companyId, entry) {
    if (!companyId) return null;
    const doc = {
      companyId,
      timestamp: nowTimestamp(),
      category: entry.category || "Criteria Version",
      actor: entry.actor || "Company Admin",
      actorType: entry.actorType || "Human",
      action: entry.action || "",
      target: entry.target || "",
      detail: entry.detail || "",
      severity: entry.severity || "Info",
      createdAt: new Date().toISOString(),
    };
    const res = await AuditLogsCollection.insertOne(doc);
    return serializeDoc({ _id: res.insertedId, ...doc });
  }

  // ==================== JOB POSTS (PUBLIC/COMPANY CRUD) ====================
  app.get("/jobpost", async (req, res) => {
    try {
      const filter = {};
      if (typeof req.query.companyId === "string" && req.query.companyId.trim()) {
        filter.companyId = req.query.companyId.trim();
      }
      if (typeof req.query.status === "string" && ALLOWED_JOB_STATUSES.includes(req.query.status)) {
        filter.status = req.query.status;
      }
      const docs = await JobCollection.find(filter)
        .sort({ createdAt: -1, _id: -1 })
        .toArray();
      return res.json(docs.map(serializeDoc));
    } catch (error) {
      console.error("GET /jobpost failed:", error);
      return res.status(500).json({ error: "Failed to fetch job posts." });
    }
  });

  app.get("/jobpost/:id", async (req, res) => {
    try {
      if (!ObjectId.isValid(req.params.id)) {
        return res.status(400).json({ error: "Invalid job ID." });
      }
      const doc = await JobCollection.findOne({ _id: new ObjectId(req.params.id) });
      if (!doc) return res.status(404).json({ error: "Job post not found." });
      return res.json(serializeDoc(doc));
    } catch (error) {
      console.error("GET /jobpost/:id failed:", error);
      return res.status(500).json({ error: "Failed to fetch job post." });
    }
  });

  app.post("/jobpost", async (req, res) => {
    try {
      const { doc, error } = buildNewJobDoc(req.body);
      if (error) return res.status(400).json({ error });
      const result = await JobCollection.insertOne(doc);
      if (doc.companyId) {
        await writeAudit(doc.companyId, {
          category: "Criteria Version",
          actor: doc.createdBy || "Company Admin",
          actorType: "Human",
          action: `Created job role (${doc.criteriaVersion})`,
          target: doc.title,
          detail: `Saved to database. Shortlist limit ${doc.shortlistLimit}, weights S${doc.weights.skills}/E${doc.weights.experience}/D${doc.weights.domainFit}/C${doc.weights.communication}.`,
          severity: "Version",
        });
      }
      return res.status(201).json(serializeDoc({ _id: result.insertedId, ...doc }));
    } catch (error) {
      console.error("POST /jobpost failed:", error);
      return res.status(500).json({ error: "Failed to create job post." });
    }
  });

  app.patch("/jobpost/:id", async (req, res) => {
    try {
      if (!ObjectId.isValid(req.params.id)) {
        return res.status(400).json({ error: "Invalid job ID." });
      }
      const _id = new ObjectId(req.params.id);
      const existing = await JobCollection.findOne({ _id });
      if (!existing) return res.status(404).json({ error: "Job post not found." });
      if (
        typeof req.body?.companyId === "string" &&
        existing.companyId &&
        req.body.companyId !== existing.companyId
      ) {
        return res.status(403).json({ error: "Forbidden." });
      }
      const { updates, error } = buildJobUpdateDoc(req.body ?? {}, existing);
      if (error) return res.status(400).json({ error });
      await JobCollection.updateOne({ _id }, { $set: updates });
      const updated = await JobCollection.findOne({ _id });
      if (req.body?.auditNote && existing.companyId) {
        await writeAudit(existing.companyId, {
          category: "Criteria Version",
          actor: req.get("x-user-name") || req.body?.actor || "Company Admin",
          actorType: "Human",
          action: req.body.auditNote.action || "Updated job role",
          target: updated.title,
          detail: req.body.auditNote.detail || "",
          severity: "Version",
        });
      }
      return res.json(serializeDoc(updated));
    } catch (error) {
      console.error("PATCH /jobpost/:id failed:", error);
      return res.status(500).json({ error: "Failed to update job post." });
    }
  });

  app.delete("/jobpost/:id", async (req, res) => {
    try {
      if (!ObjectId.isValid(req.params.id)) {
        return res.status(400).json({ error: "Invalid job ID." });
      }
      const _id = new ObjectId(req.params.id);
      const existing = await JobCollection.findOne({ _id });
      if (!existing) return res.status(404).json({ error: "Job post not found." });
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

  // ==================== COMPANY WORKSPACE ====================
  app.get("/company/workspace", async (req, res) => {
    try {
      const id = getIdentity(req);
      if (!id.userId) return res.status(401).json({ error: "Missing company identity." });

      const [settings, team, jobs, candidateDocs, batches, approvals, chatMessages, auditLogs] =
        await Promise.all([
          CompanySettingsCollection.findOne({ companyId: id.userId }),
          CompanyTeamCollection.find({ companyId: id.userId }).sort({ createdAt: 1 }).toArray(),
          JobCollection.find({ companyId: id.userId }).sort({ createdAt: -1, _id: -1 }).toArray(),
          ApplicationsCollection.find({ companyId: id.userId })
            .sort({ createdAt: -1, _id: -1 })
            .toArray(),
          BatchesCollection.find({ companyId: id.userId }).sort({ createdAt: -1 }).toArray(),
          ApprovalsCollection.find({ companyId: id.userId }).sort({ createdAt: -1 }).toArray(),
          MessagesCollection.find({ ownerType: "company", ownerId: id.userId })
            .sort({ createdAt: 1 })
            .toArray(),
          AuditLogsCollection.find({ companyId: id.userId })
            .sort({ createdAt: -1 })
            .limit(200)
            .toArray(),
        ]);

      const companyProfile = {
        ...DEFAULT_COMPANY_PROFILE,
        name: id.companyName || id.userName || "",
        contactEmail: id.userEmail || "",
        ...(settings?.companyProfile || {}),
      };
      const retention = {
        ...DEFAULT_RETENTION,
        ...(settings?.retention || {}),
      };

      return res.json({
        companyProfile,
        retention,
        team: team.map(serializeDoc),
        jobs: jobs.map(serializeDoc),
        candidates: candidateDocs.map(formatCandidateDoc),
        batches: batches.map(serializeDoc),
        approvals: approvals.map(serializeDoc),
        chatMessages: chatMessages.map(serializeDoc),
        auditLogs: auditLogs.map(serializeDoc),
      });
    } catch (error) {
      console.error("GET /company/workspace failed:", error);
      return res.status(500).json({ error: "Failed to load company workspace." });
    }
  });

  app.patch("/company/profile", async (req, res) => {
    try {
      const id = getIdentity(req);
      if (!id.userId) return res.status(401).json({ error: "Missing company identity." });
      const allowed = [
        "name",
        "slug",
        "industry",
        "size",
        "website",
        "location",
        "contactEmail",
        "description",
        "brandTagline",
      ];
      const patch = {};
      for (const key of allowed) {
        if (typeof req.body?.[key] === "string") {
          patch[`companyProfile.${key}`] = req.body[key].trim();
        }
      }
      patch.updatedAt = new Date().toISOString();
      await CompanySettingsCollection.updateOne(
        { companyId: id.userId },
        { $set: patch, $setOnInsert: { companyId: id.userId } },
        { upsert: true },
      );
      const doc = await CompanySettingsCollection.findOne({ companyId: id.userId });
      const audit = await writeAudit(id.userId, {
        category: "Criteria Version",
        actor: id.userName || id.userEmail || "Company Admin",
        action: "Updated company profile details",
        target: req.body?.name || id.companyName || "Workspace Profile",
        detail: "Organization metadata saved to database.",
        severity: "Info",
      });
      return res.json({
        companyProfile: { ...DEFAULT_COMPANY_PROFILE, ...(doc?.companyProfile || {}) },
        auditLog: audit,
      });
    } catch (error) {
      console.error("PATCH /company/profile failed:", error);
      return res.status(500).json({ error: "Failed to update company profile." });
    }
  });

  app.patch("/company/retention", async (req, res) => {
    try {
      const id = getIdentity(req);
      if (!id.userId) return res.status(401).json({ error: "Missing company identity." });
      const patch = {};
      for (const numKey of [
        "candidateCvDays",
        "rejectedAutoArchiveDays",
        "auditLogYears",
        "boundaryBufferMargin",
      ]) {
        if (req.body?.[numKey] !== undefined) {
          const val = Number(req.body[numKey]);
          if (Number.isFinite(val) && val >= 0) {
            patch[`retention.${numKey}`] = Math.round(val);
          }
        }
      }
      for (const boolKey of [
        "autoRedactDemographics",
        "requireOverrideReason",
        "enableBoundaryBuffer",
        "humanApprovalForEmails",
        "humanApprovalForStageUpdates",
      ]) {
        if (typeof req.body?.[boolKey] === "boolean") {
          patch[`retention.${boolKey}`] = req.body[boolKey];
        }
      }
      patch.updatedAt = new Date().toISOString();
      await CompanySettingsCollection.updateOne(
        { companyId: id.userId },
        { $set: patch, $setOnInsert: { companyId: id.userId } },
        { upsert: true },
      );
      const doc = await CompanySettingsCollection.findOne({ companyId: id.userId });
      const audit = await writeAudit(id.userId, {
        category: "Criteria Version",
        actor: id.userName || id.userEmail || "Company Admin",
        action: "Updated retention & fairness policy",
        target: "Workspace Settings",
        detail: "Saved retention window and human-in-the-loop guardrail preferences.",
        severity: "Version",
      });
      return res.json({
        retention: { ...DEFAULT_RETENTION, ...(doc?.retention || {}) },
        auditLog: audit,
      });
    } catch (error) {
      console.error("PATCH /company/retention failed:", error);
      return res.status(500).json({ error: "Failed to update retention settings." });
    }
  });

  app.post("/company/team", async (req, res) => {
    try {
      const id = getIdentity(req);
      if (!id.userId) return res.status(401).json({ error: "Missing company identity." });
      const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
      const email = typeof req.body?.email === "string" ? req.body.email.trim() : "";
      if (!name || !email) return res.status(400).json({ error: "Name and email are required." });
      const role = ALLOWED_TEAM_ROLES.includes(req.body?.role) ? req.body.role : "Recruiter";
      const doc = {
        companyId: id.userId,
        name,
        email,
        role,
        title: typeof req.body?.title === "string" ? req.body.title.trim() : role,
        status: "Invited",
        assignedJobs: Array.isArray(req.body?.assignedJobs) ? req.body.assignedJobs : [],
        lastActive: "Pending invite",
        createdAt: new Date().toISOString(),
      };
      const result = await CompanyTeamCollection.insertOne(doc);
      const audit = await writeAudit(id.userId, {
        category: "Human Override",
        actor: id.userName || id.userEmail || "Company Admin",
        action: `Invited team member (${role})`,
        target: email,
        detail: `Assigned to ${doc.assignedJobs.length} role(s).`,
        severity: "Info",
      });
      return res.status(201).json({ member: serializeDoc({ _id: result.insertedId, ...doc }), auditLog: audit });
    } catch (error) {
      console.error("POST /company/team failed:", error);
      return res.status(500).json({ error: "Failed to add team member." });
    }
  });

  app.patch("/company/team/:id", async (req, res) => {
    try {
      const id = getIdentity(req);
      if (!id.userId) return res.status(401).json({ error: "Missing company identity." });
      if (!ObjectId.isValid(req.params.id)) return res.status(400).json({ error: "Invalid member ID." });
      const role = ALLOWED_TEAM_ROLES.includes(req.body?.role) ? req.body.role : null;
      if (!role) return res.status(400).json({ error: "Invalid team role." });
      const _id = new ObjectId(req.params.id);
      const existing = await CompanyTeamCollection.findOne({ _id, companyId: id.userId });
      if (!existing) return res.status(404).json({ error: "Team member not found." });
      await CompanyTeamCollection.updateOne({ _id }, { $set: { role } });
      const updated = await CompanyTeamCollection.findOne({ _id });
      const audit = await writeAudit(id.userId, {
        category: "Human Override",
        actor: id.userName || id.userEmail || "Company Admin",
        action: `Changed team role: ${existing.role} → ${role}`,
        target: existing.name,
        detail: "Updated reviewer permissions.",
        severity: "Info",
      });
      return res.json({ member: serializeDoc(updated), auditLog: audit });
    } catch (error) {
      console.error("PATCH /company/team/:id failed:", error);
      return res.status(500).json({ error: "Failed to update team member." });
    }
  });

  app.delete("/company/team/:id", async (req, res) => {
    try {
      const id = getIdentity(req);
      if (!id.userId) return res.status(401).json({ error: "Missing company identity." });
      if (!ObjectId.isValid(req.params.id)) return res.status(400).json({ error: "Invalid member ID." });
      const _id = new ObjectId(req.params.id);
      const existing = await CompanyTeamCollection.findOne({ _id, companyId: id.userId });
      if (!existing) return res.status(404).json({ error: "Team member not found." });
      await CompanyTeamCollection.deleteOne({ _id });
      const audit = await writeAudit(id.userId, {
        category: "Human Override",
        actor: id.userName || id.userEmail || "Company Admin",
        action: "Removed team member",
        target: existing.name,
        detail: "Revoked workspace access.",
        severity: "Warning",
      });
      return res.json({ deleted: true, id: req.params.id, auditLog: audit });
    } catch (error) {
      console.error("DELETE /company/team/:id failed:", error);
      return res.status(500).json({ error: "Failed to remove team member." });
    }
  });

  app.post("/company/batches", async (req, res) => {
    try {
      const id = getIdentity(req);
      if (!id.userId) return res.status(401).json({ error: "Missing company identity." });
      const files = Array.isArray(req.body?.files)
        ? req.body.files.map((f) => String(f || "").trim()).filter(Boolean)
        : [];
      if (files.length === 0) return res.status(400).json({ error: "At least one file is required." });

      const jobId = typeof req.body?.jobId === "string" ? req.body.jobId.trim() : "";
      const job = ObjectId.isValid(jobId) ? await JobCollection.findOne({ _id: new ObjectId(jobId) }) : null;
      const nowLabel = nowTimestamp().slice(0, 16);
      const nowIso = new Date().toISOString();

      const newCandidates = [];
      const errorDetails = [];
      for (const fileName of files) {
        const base = fileName.replace(/\.(pdf|docx?)$/i, "").replace(/[_-]+/g, " ").trim();
        const isWarn = /scan|old|image/i.test(fileName);
        const doc = {
          companyId: id.userId,
          companyName: id.companyName || id.userName || "",
          jobId: job ? job._id.toString() : jobId,
          jobTitle: job?.title || "Open Role",
          seekerId: null,
          seekerName: base || "Uploaded Candidate",
          seekerEmail: `${(base || "candidate").toLowerCase().replace(/[^a-z0-9]+/g, ".")}@pending.local`,
          stage: "New",
          matchScore: 70,
          boundaryFlag: false,
          experienceYears: 0,
          source: "Batch Upload",
          cvFile: fileName,
          cvVersion: "v1.0",
          fileFormat: /\.docx?$/i.test(fileName) ? "DOCX" : "PDF",
          uploadedAt: nowLabel,
          appliedDate: todayISO(),
          lastUpdate: todayISO(),
          parsingStatus: isWarn ? "Needs Attention" : "Parsed",
          parsingNote: isWarn
            ? "Image-heavy layout detected; verify extracted details manually."
            : "Queued in database (metadata recorded).",
          location: "",
          matchedSkills: [],
          missingSkills: job?.requiredSkills || [],
          evidenceSnippets: [],
          tags: ["Batch Import"],
          scores: { skills: 3, experience: 3, domainFit: 3, communication: 3 },
          notes: [],
          updates: [{ date: todayISO(), label: `Imported via batch upload (${fileName})` }],
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        const inserted = await ApplicationsCollection.insertOne(doc);
        newCandidates.push(formatCandidateDoc({ _id: inserted.insertedId, ...doc }));
        if (isWarn) {
          errorDetails.push({
            file: fileName,
            code: "PARSE_WARN_SCAN",
            message: "Image-heavy PDF layout detected. Review manually.",
          });
        }
      }

      const batchDoc = {
        companyId: id.userId,
        name:
          typeof req.body?.name === "string" && req.body.name.trim()
            ? req.body.name.trim()
            : `Batch Upload (${files.length} CVs)`,
        jobId: job ? job._id.toString() : jobId,
        uploadedBy: id.userName || id.userEmail || "Company Admin",
        uploadedAt: nowLabel,
        totalFiles: files.length,
        parsed: files.length - errorDetails.length,
        processing: 0,
        errors: errorDetails.length,
        status: errorDetails.length > 0 ? "Attention Needed" : "Completed",
        errorDetails,
        createdAt: nowIso,
      };
      const batchRes = await BatchesCollection.insertOne(batchDoc);
      const audit = await writeAudit(id.userId, {
        category: "Model & Agent",
        actor: "CV Batch Intake",
        actorType: "System",
        action: `Processed batch upload (${files.length} CVs)`,
        target: batchDoc.name,
        detail: `${batchDoc.parsed} parsed, ${batchDoc.errors} warning(s).`,
        severity: batchDoc.errors > 0 ? "Warning" : "Info",
      });
      return res.status(201).json({
        batch: serializeDoc({ _id: batchRes.insertedId, ...batchDoc }),
        candidates: newCandidates,
        auditLog: audit,
      });
    } catch (error) {
      console.error("POST /company/batches failed:", error);
      return res.status(500).json({ error: "Failed to process batch upload." });
    }
  });

  app.patch("/company/candidates/:id", async (req, res) => {
    try {
      const id = getIdentity(req);
      if (!id.userId) return res.status(401).json({ error: "Missing company identity." });
      if (!ObjectId.isValid(req.params.id)) return res.status(400).json({ error: "Invalid candidate ID." });
      const _id = new ObjectId(req.params.id);
      const existing = await ApplicationsCollection.findOne({ _id, companyId: id.userId });
      if (!existing) return res.status(404).json({ error: "Candidate not found." });

      const updates = { updatedAt: new Date().toISOString() };
      let audit = null;

      if (req.body?.stage !== undefined) {
        if (!ALLOWED_CANDIDATE_STAGES.includes(req.body.stage)) {
          return res.status(400).json({ error: "Invalid candidate stage." });
        }
        updates.stage = req.body.stage;
        updates.lastUpdate = todayISO();
        const reason = typeof req.body?.reason === "string" ? req.body.reason.trim() : "";
        updates.updates = [
          { date: todayISO(), label: `Status updated to ${mapCompanyStageToSeekerStage(req.body.stage)}` },
          ...(Array.isArray(existing.updates) ? existing.updates : []),
        ];
        audit = await writeAudit(id.userId, {
          category: "Human Override",
          actor: id.userName || id.userEmail || "Company Admin",
          action: `Moved stage: ${existing.stage} → ${req.body.stage}`,
          target: existing.seekerName || existing.name || "Candidate",
          detail: reason || "Manual reviewer stage decision.",
          severity: "Override",
        });
      }
      if (req.body?.scores && typeof req.body.scores === "object") {
        updates.scores = req.body.scores;
      }
      if (Array.isArray(req.body?.tags)) {
        updates.tags = req.body.tags;
      }

      await ApplicationsCollection.updateOne({ _id }, { $set: updates });
      const updated = await ApplicationsCollection.findOne({ _id });
      return res.json({ candidate: formatCandidateDoc(updated), auditLog: audit });
    } catch (error) {
      console.error("PATCH /company/candidates/:id failed:", error);
      return res.status(500).json({ error: "Failed to update candidate." });
    }
  });

  app.post("/company/candidates/:id/notes", async (req, res) => {
    try {
      const id = getIdentity(req);
      if (!id.userId) return res.status(401).json({ error: "Missing company identity." });
      if (!ObjectId.isValid(req.params.id)) return res.status(400).json({ error: "Invalid candidate ID." });
      const text = typeof req.body?.text === "string" ? req.body.text.trim() : "";
      if (!text) return res.status(400).json({ error: "Note text is required." });

      const _id = new ObjectId(req.params.id);
      const existing = await ApplicationsCollection.findOne({ _id, companyId: id.userId });
      if (!existing) return res.status(404).json({ error: "Candidate not found." });

      const note = {
        id: `n-${Date.now()}`,
        author: id.userName || id.userEmail || "Company Admin",
        date: todayISO(),
        text,
      };
      await ApplicationsCollection.updateOne(
        { _id },
        { $push: { notes: { $each: [note], $position: 0 } }, $set: { updatedAt: new Date().toISOString() } },
      );
      const updated = await ApplicationsCollection.findOne({ _id });
      return res.status(201).json({ candidate: formatCandidateDoc(updated), note });
    } catch (error) {
      console.error("POST /company/candidates/:id/notes failed:", error);
      return res.status(500).json({ error: "Failed to add note." });
    }
  });

  app.post("/company/approvals", async (req, res) => {
    try {
      const id = getIdentity(req);
      if (!id.userId) return res.status(401).json({ error: "Missing company identity." });
      const doc = {
        companyId: id.userId,
        type: typeof req.body?.type === "string" ? req.body.type : "Email Draft",
        title: typeof req.body?.title === "string" ? req.body.title.trim() : "Pending action",
        role: typeof req.body?.role === "string" ? req.body.role : "Open Role",
        candidateId: req.body?.candidateId || null,
        candidateName: req.body?.candidateName || "",
        priority: req.body?.priority || "Medium",
        impact: req.body?.impact || "Requires human approval before execution.",
        preview: req.body?.preview || "",
        requestedBy: id.userName || "Recruiter Copilot",
        requestedAt: nowTimestamp().slice(0, 16),
        status: "Pending",
        createdAt: new Date().toISOString(),
      };
      const result = await ApprovalsCollection.insertOne(doc);
      const approval = serializeDoc({ _id: result.insertedId, ...doc });
      const audit = await writeAudit(id.userId, {
        category: "Model & Agent",
        actor: "Recruiter Copilot",
        actorType: "AI",
        action: `Queued ${doc.type.toLowerCase()} for approval`,
        target: doc.title,
        detail: "Requires human sign-off before execution.",
        severity: "Info",
      });
      return res.status(201).json({ approval, auditLog: audit });
    } catch (error) {
      console.error("POST /company/approvals failed:", error);
      return res.status(500).json({ error: "Failed to create approval item." });
    }
  });

  app.patch("/company/approvals/:id", async (req, res) => {
    try {
      const id = getIdentity(req);
      if (!id.userId) return res.status(401).json({ error: "Missing company identity." });
      if (!ObjectId.isValid(req.params.id)) return res.status(400).json({ error: "Invalid approval ID." });
      const decision = req.body?.decision;
      if (!["Approved", "Rejected"].includes(decision)) {
        return res.status(400).json({ error: "decision must be Approved or Rejected." });
      }
      const _id = new ObjectId(req.params.id);
      const existing = await ApprovalsCollection.findOne({ _id, companyId: id.userId });
      if (!existing) return res.status(404).json({ error: "Approval item not found." });
      const note = typeof req.body?.note === "string" ? req.body.note.trim() : "";
      await ApprovalsCollection.updateOne(
        { _id },
        { $set: { status: decision, resolvedAt: nowTimestamp().slice(0, 16), resolutionNote: note } },
      );
      if (decision === "Approved" && existing.type === "Stage Update" && ObjectId.isValid(existing.candidateId || "")) {
        await ApplicationsCollection.updateOne(
          { _id: new ObjectId(existing.candidateId), companyId: id.userId },
          {
            $set: { stage: "Shortlisted", lastUpdate: todayISO(), updatedAt: new Date().toISOString() },
            $push: { updates: { $each: [{ date: todayISO(), label: "Status updated to Shortlisted" }], $position: 0 } },
          },
        );
      }
      const updated = await ApprovalsCollection.findOne({ _id });
      const audit = await writeAudit(id.userId, {
        category: "Human Override",
        actor: id.userName || id.userEmail || "Company Admin",
        action: `${decision} AI approval item`,
        target: existing.title,
        detail: note || `${decision} from Approval Inbox.`,
        severity: decision === "Approved" ? "Override" : "Notice",
      });
      return res.json({ approval: serializeDoc(updated), auditLog: audit });
    } catch (error) {
      console.error("PATCH /company/approvals/:id failed:", error);
      return res.status(500).json({ error: "Failed to resolve approval." });
    }
  });

  app.post("/company/chat", async (req, res) => {
    try {
      const id = getIdentity(req);
      if (!id.userId) return res.status(401).json({ error: "Missing company identity." });
      const text = typeof req.body?.text === "string" ? req.body.text.trim() : "";
      if (!text) return res.status(400).json({ error: "Message text is required." });

      const t = nowTime();
      const nowIso = new Date().toISOString();
      const userDoc = {
        ownerType: "company",
        ownerId: id.userId,
        role: "user",
        timestamp: t,
        text,
        citations: [],
        createdAt: nowIso,
      };
      const userRes = await MessagesCollection.insertOne(userDoc);

      const [activeJobsCount, candidates, pendingApprovalsCount] = await Promise.all([
        JobCollection.countDocuments({ companyId: id.userId, status: "Active" }),
        ApplicationsCollection.find({ companyId: id.userId }).toArray(),
        ApprovalsCollection.countDocuments({ companyId: id.userId, status: "Pending" }),
      ]);

      const lower = text.toLowerCase();
      let replyText =
        `Your live workspace currently has ${activeJobsCount} active role(s), ${candidates.length} candidate application(s), and ${pendingApprovalsCount} pending approval item(s).`;
      let citations = ["Live Database", "Human Approval Guardrail"];
      let createdApproval = null;

      if (lower.includes("boundary") || lower.includes("fair")) {
        const boundary = candidates.filter(
          (c) => c.boundaryFlag && c.stage !== "Shortlisted" && c.stage !== "Rejected",
        );
        replyText =
          boundary.length > 0
            ? `Candidates awaiting boundary human review: ${boundary.map((c) => `${c.seekerName} (${c.matchScore}%)`).join(", ")}.`
            : "No unresolved candidates remain inside the boundary buffer right now.";
        citations = ["Boundary Review Queue"];
      } else if (lower.includes("email") || lower.includes("invite") || lower.includes("schedule")) {
        const target = candidates.find((c) => c.stage === "Shortlisted") || candidates[0];
        if (!target) {
          replyText = "There are no candidates yet to draft an invitation for. Once a seeker applies or you upload a batch, I can queue a draft email for human sign-off.";
          citations = ["Candidates Directory"];
        } else {
          const approvalDoc = {
            companyId: id.userId,
            type: "Email Draft",
            title: `Send interview invitation to ${target.seekerName}`,
            role: target.jobTitle || "Open Role",
            candidateId: target._id.toString(),
            candidateName: target.seekerName,
            priority: "Medium",
            impact: "Sends candidate email only after human sign-off.",
            preview: `Subject: Next steps — ${target.jobTitle || "Open Role"}\n\nHi ${target.seekerName}, thank you for applying! Our hiring team would like to schedule an introductory conversation.`,
            requestedBy: "Recruiter Copilot",
            requestedAt: nowTimestamp().slice(0, 16),
            status: "Pending",
            createdAt: new Date().toISOString(),
          };
          const aRes = await ApprovalsCollection.insertOne(approvalDoc);
          createdApproval = serializeDoc({ _id: aRes.insertedId, ...approvalDoc });
          replyText = `Drafted an interview invitation for ${target.seekerName} and added it to your Approval Inbox.`;
          citations = [target.seekerName, "Approval Inbox"];
        }
      }

      const aiDoc = {
        ownerType: "company",
        ownerId: id.userId,
        role: "assistant",
        timestamp: t,
        text: replyText,
        citations,
        createdAt: new Date(Date.now() + 1).toISOString(),
      };
      const aiRes = await MessagesCollection.insertOne(aiDoc);

      return res.status(201).json({
        messages: [
          serializeDoc({ _id: userRes.insertedId, ...userDoc }),
          serializeDoc({ _id: aiRes.insertedId, ...aiDoc }),
        ],
        approval: createdApproval,
      });
    } catch (error) {
      console.error("POST /company/chat failed:", error);
      return res.status(500).json({ error: "Failed to process chat message." });
    }
  });

  // ==================== SEEKER WORKSPACE ====================
  app.get("/seeker/workspace", async (req, res) => {
    try {
      const id = getIdentity(req);
      if (!id.userId) return res.status(401).json({ error: "Missing seeker identity." });

      const [
        profileDoc,
        cvs,
        savedDocs,
        appDocs,
        activeJobs,
        roadmap,
        reminders,
        bullets,
        chatMessages,
      ] = await Promise.all([
        SeekerProfilesCollection.findOne({ seekerId: id.userId }),
        SeekerCvsCollection.find({ seekerId: id.userId }).sort({ createdAt: -1 }).toArray(),
        SeekerSavedJobsCollection.find({ seekerId: id.userId }).toArray(),
        ApplicationsCollection.find({ seekerId: id.userId }).sort({ createdAt: -1 }).toArray(),
        JobCollection.find({ status: "Active" }).sort({ createdAt: -1, _id: -1 }).toArray(),
        SeekerRoadmapCollection.find({ seekerId: id.userId }).sort({ createdAt: -1 }).toArray(),
        SeekerRemindersCollection.find({ seekerId: id.userId }).sort({ createdAt: -1 }).toArray(),
        SeekerBulletsCollection.find({ seekerId: id.userId }).sort({ createdAt: -1 }).toArray(),
        MessagesCollection.find({ ownerType: "seeker", ownerId: id.userId })
          .sort({ createdAt: 1 })
          .toArray(),
      ]);

      const profile = {
        ...DEFAULT_SEEKER_PROFILE,
        fullName: id.userName || "",
        email: id.userEmail || "",
        ...(profileDoc?.profile || {}),
      };
      const preferences = {
        ...DEFAULT_SEEKER_PREFERENCES,
        ...(profileDoc?.preferences || {}),
      };
      const savedSet = new Set(savedDocs.map((d) => d.jobId));
      const appliedSet = new Set(appDocs.map((d) => d.jobId));
      const applications = appDocs.map((doc) => ({
        id: doc._id.toString(),
        _id: doc._id,
        jobId: doc.jobId,
        role: doc.jobTitle || "Open Role",
        company: doc.companyName || "Employer",
        stage: mapCompanyStageToSeekerStage(doc.stage),
        appliedDate: doc.appliedDate || todayISO(),
        lastUpdate: doc.lastUpdate || doc.appliedDate || todayISO(),
        cvVersion: doc.cvVersion || "v1.0",
        matchScore: typeof doc.matchScore === "number" ? doc.matchScore : 0,
        note: doc.parsingNote || "Submitted application.",
        updates: Array.isArray(doc.updates) ? doc.updates : [],
      }));

      return res.json({
        profile,
        preferences,
        deletionRequested: Boolean(profileDoc?.deletionRequested),
        cvs: cvs.map(serializeDoc),
        jobs: activeJobs.map((j) => formatSeekerJob(j, savedSet, appliedSet, profile.skills)),
        applications,
        bulletSuggestions: bullets.map(serializeDoc),
        roadmap: roadmap.map(serializeDoc),
        reminders: reminders.map(serializeDoc),
        chatMessages: chatMessages.map(serializeDoc),
      });
    } catch (error) {
      console.error("GET /seeker/workspace failed:", error);
      return res.status(500).json({ error: "Failed to load seeker workspace." });
    }
  });

  app.patch("/seeker/profile", async (req, res) => {
    try {
      const id = getIdentity(req);
      if (!id.userId) return res.status(401).json({ error: "Missing seeker identity." });
      const patch = { updatedAt: new Date().toISOString() };
      for (const key of [
        "fullName",
        "headline",
        "email",
        "phone",
        "location",
        "preferredArrangement",
        "targetRole",
        "salaryExpectation",
        "portfolioUrl",
        "githubUrl",
        "summary",
      ]) {
        if (typeof req.body?.[key] === "string") {
          patch[`profile.${key}`] = req.body[key].trim();
        }
      }
      if (req.body?.yearsExperience !== undefined) {
        const y = Number(req.body.yearsExperience);
        if (Number.isFinite(y) && y >= 0) patch["profile.yearsExperience"] = y;
      }
      if (req.body?.skills !== undefined) {
        patch["profile.skills"] = normalizeSkills(req.body.skills);
      }
      if (Array.isArray(req.body?.experience)) {
        patch["profile.experience"] = req.body.experience;
      }

      await SeekerProfilesCollection.updateOne(
        { seekerId: id.userId },
        { $set: patch, $setOnInsert: { seekerId: id.userId } },
        { upsert: true },
      );
      const doc = await SeekerProfilesCollection.findOne({ seekerId: id.userId });
      return res.json({
        profile: {
          ...DEFAULT_SEEKER_PROFILE,
          fullName: id.userName || "",
          email: id.userEmail || "",
          ...(doc?.profile || {}),
        },
      });
    } catch (error) {
      console.error("PATCH /seeker/profile failed:", error);
      return res.status(500).json({ error: "Failed to update seeker profile." });
    }
  });

  app.patch("/seeker/preferences", async (req, res) => {
    try {
      const id = getIdentity(req);
      if (!id.userId) return res.status(401).json({ error: "Missing seeker identity." });
      const patch = { updatedAt: new Date().toISOString() };
      for (const key of Object.keys(DEFAULT_SEEKER_PREFERENCES)) {
        if (typeof req.body?.[key] === "boolean") {
          patch[`preferences.${key}`] = req.body[key];
        }
      }
      if (typeof req.body?.deletionRequested === "boolean") {
        patch.deletionRequested = req.body.deletionRequested;
      }
      await SeekerProfilesCollection.updateOne(
        { seekerId: id.userId },
        { $set: patch, $setOnInsert: { seekerId: id.userId } },
        { upsert: true },
      );
      const doc = await SeekerProfilesCollection.findOne({ seekerId: id.userId });
      return res.json({
        preferences: { ...DEFAULT_SEEKER_PREFERENCES, ...(doc?.preferences || {}) },
        deletionRequested: Boolean(doc?.deletionRequested),
      });
    } catch (error) {
      console.error("PATCH /seeker/preferences failed:", error);
      return res.status(500).json({ error: "Failed to update preferences." });
    }
  });

  app.post("/seeker/jobs/:jobId/save", async (req, res) => {
    try {
      const id = getIdentity(req);
      if (!id.userId) return res.status(401).json({ error: "Missing seeker identity." });
      const { jobId } = req.params;
      const existing = await SeekerSavedJobsCollection.findOne({ seekerId: id.userId, jobId });
      if (existing) {
        await SeekerSavedJobsCollection.deleteOne({ _id: existing._id });
        return res.json({ jobId, saved: false });
      }
      await SeekerSavedJobsCollection.insertOne({
        seekerId: id.userId,
        jobId,
        createdAt: new Date().toISOString(),
      });
      return res.json({ jobId, saved: true });
    } catch (error) {
      console.error("POST /seeker/jobs/:jobId/save failed:", error);
      return res.status(500).json({ error: "Failed to toggle saved job." });
    }
  });

  app.post("/seeker/applications", async (req, res) => {
    try {
      const id = getIdentity(req);
      if (!id.userId) return res.status(401).json({ error: "Missing seeker identity." });
      const jobId = typeof req.body?.jobId === "string" ? req.body.jobId.trim() : "";
      if (!ObjectId.isValid(jobId)) return res.status(400).json({ error: "Invalid job ID." });

      const job = await JobCollection.findOne({ _id: new ObjectId(jobId) });
      if (!job) return res.status(404).json({ error: "Job not found." });

      const already = await ApplicationsCollection.findOne({ seekerId: id.userId, jobId });
      if (already) return res.status(409).json({ error: "Already applied to this job." });

      const [profileDoc, activeCv] = await Promise.all([
        SeekerProfilesCollection.findOne({ seekerId: id.userId }),
        SeekerCvsCollection.findOne({ seekerId: id.userId, status: "Active" }),
      ]);
      const seekerSkills = profileDoc?.profile?.skills || [];
      const { matchScore, matchedSkills, missingSkills } = computeSkillMatch(job, seekerSkills);
      const nowIso = new Date().toISOString();
      const cvVersion = activeCv?.version || "Profile";
      const cvFormat = activeCv?.format || "PDF";

      const doc = {
        jobId,
        jobTitle: job.title,
        companyId: job.companyId || null,
        companyName: job.companyName || "Employer",
        seekerId: id.userId,
        seekerName: profileDoc?.profile?.fullName || id.userName || id.userEmail || "Applicant",
        seekerEmail: profileDoc?.profile?.email || id.userEmail || "",
        location: profileDoc?.profile?.location || "",
        experienceYears: Number(profileDoc?.profile?.yearsExperience) || 0,
        stage: "New",
        appliedDate: todayISO(),
        lastUpdate: todayISO(),
        uploadedAt: nowTimestamp().slice(0, 16),
        source: "ChakriKhuji Portal",
        cvFile: activeCv?.fileName || "",
        cvVersion,
        fileFormat: cvFormat,
        matchScore,
        boundaryFlag: matchScore >= 68 && matchScore <= 76,
        parsingStatus: "Parsed",
        parsingNote: "Applied directly via seeker portal.",
        matchedSkills,
        missingSkills,
        evidenceSnippets: [],
        tags: ["Portal Application"],
        scores: { skills: 3, experience: 3, domainFit: 3, communication: 3 },
        notes: [],
        updates: [
          {
            date: todayISO(),
            label: `Application submitted with ${cvVersion} (${cvFormat})`,
          },
        ],
        createdAt: nowIso,
        updatedAt: nowIso,
      };

      const result = await ApplicationsCollection.insertOne(doc);
      if (job.companyId) {
        await writeAudit(job.companyId, {
          category: "Model & Agent",
          actor: "Portal Intake",
          actorType: "System",
          action: "New candidate application received",
          target: `${doc.seekerName} · ${job.title}`,
          detail: `Match score ${matchScore}% based on profile skills.`,
          severity: "Info",
        });
      }

      return res.status(201).json({
        id: result.insertedId.toString(),
        jobId,
        role: job.title,
        company: doc.companyName,
        stage: "Applied",
        appliedDate: doc.appliedDate,
        lastUpdate: doc.lastUpdate,
        cvVersion,
        matchScore,
        note: doc.parsingNote,
        updates: doc.updates,
      });
    } catch (error) {
      console.error("POST /seeker/applications failed:", error);
      return res.status(500).json({ error: "Failed to submit application." });
    }
  });

  app.delete("/seeker/applications/:id", async (req, res) => {
    try {
      const id = getIdentity(req);
      if (!id.userId) return res.status(401).json({ error: "Missing seeker identity." });
      if (!ObjectId.isValid(req.params.id)) return res.status(400).json({ error: "Invalid application ID." });
      const _id = new ObjectId(req.params.id);
      const existing = await ApplicationsCollection.findOne({ _id, seekerId: id.userId });
      if (!existing) return res.status(404).json({ error: "Application not found." });
      await ApplicationsCollection.deleteOne({ _id });
      return res.json({ deleted: true, id: req.params.id, jobId: existing.jobId });
    } catch (error) {
      console.error("DELETE /seeker/applications/:id failed:", error);
      return res.status(500).json({ error: "Failed to withdraw application." });
    }
  });

  app.post("/seeker/cvs", async (req, res) => {
    try {
      const id = getIdentity(req);
      if (!id.userId) return res.status(401).json({ error: "Missing seeker identity." });
      const fileName = typeof req.body?.fileName === "string" ? req.body.fileName.trim() : "";
      if (!fileName) return res.status(400).json({ error: "fileName is required." });
      const count = await SeekerCvsCollection.countDocuments({ seekerId: id.userId });
      await SeekerCvsCollection.updateMany({ seekerId: id.userId }, { $set: { status: "Archived" } });
      const doc = {
        seekerId: id.userId,
        version: `v${count + 1}.0`,
        fileName,
        format: /\.docx?$/i.test(fileName) ? "DOCX" : "PDF",
        size: typeof req.body?.size === "string" ? req.body.size : "—",
        uploadedAt: nowTimestamp().slice(0, 16),
        status: "Active",
        atsScore: 0,
        parsingStatus: "Parsed",
        parsedNote: "CV metadata saved to database.",
        corrections: [],
        createdAt: new Date().toISOString(),
      };
      const result = await SeekerCvsCollection.insertOne(doc);
      return res.status(201).json(serializeDoc({ _id: result.insertedId, ...doc }));
    } catch (error) {
      console.error("POST /seeker/cvs failed:", error);
      return res.status(500).json({ error: "Failed to save CV version." });
    }
  });

  app.patch("/seeker/cvs/:id/activate", async (req, res) => {
    try {
      const id = getIdentity(req);
      if (!id.userId) return res.status(401).json({ error: "Missing seeker identity." });
      if (!ObjectId.isValid(req.params.id)) return res.status(400).json({ error: "Invalid CV ID." });
      const _id = new ObjectId(req.params.id);
      const existing = await SeekerCvsCollection.findOne({ _id, seekerId: id.userId });
      if (!existing) return res.status(404).json({ error: "CV not found." });
      await SeekerCvsCollection.updateMany({ seekerId: id.userId }, { $set: { status: "Archived" } });
      await SeekerCvsCollection.updateOne({ _id }, { $set: { status: "Active" } });
      return res.json({ activated: true, id: req.params.id });
    } catch (error) {
      console.error("PATCH /seeker/cvs/:id/activate failed:", error);
      return res.status(500).json({ error: "Failed to activate CV." });
    }
  });

  app.delete("/seeker/cvs/:id", async (req, res) => {
    try {
      const id = getIdentity(req);
      if (!id.userId) return res.status(401).json({ error: "Missing seeker identity." });
      if (!ObjectId.isValid(req.params.id)) return res.status(400).json({ error: "Invalid CV ID." });
      const _id = new ObjectId(req.params.id);
      const existing = await SeekerCvsCollection.findOne({ _id, seekerId: id.userId });
      if (!existing) return res.status(404).json({ error: "CV not found." });
      await SeekerCvsCollection.deleteOne({ _id });
      const latest = await SeekerCvsCollection.findOne({ seekerId: id.userId }, { sort: { createdAt: -1 } });
      if (latest && existing.status === "Active") {
        await SeekerCvsCollection.updateOne({ _id: latest._id }, { $set: { status: "Active" } });
      }
      return res.json({ deleted: true, id: req.params.id });
    } catch (error) {
      console.error("DELETE /seeker/cvs/:id failed:", error);
      return res.status(500).json({ error: "Failed to delete CV." });
    }
  });

  app.post("/seeker/roadmap", async (req, res) => {
    try {
      const id = getIdentity(req);
      if (!id.userId) return res.status(401).json({ error: "Missing seeker identity." });
      const skill = typeof req.body?.skill === "string" ? req.body.skill.trim() : "";
      if (!skill) return res.status(400).json({ error: "Skill name is required." });
      const doc = {
        seekerId: id.userId,
        skill,
        category: typeof req.body?.category === "string" ? req.body.category.trim() : "Technical",
        status: ALLOWED_ROADMAP_STATUSES.includes(req.body?.status) ? req.body.status : "Not Started",
        priority: typeof req.body?.priority === "string" ? req.body.priority : "Medium",
        resourceUrl: typeof req.body?.resourceUrl === "string" ? req.body.resourceUrl : "",
        reason: typeof req.body?.reason === "string" ? req.body.reason : "",
        createdAt: new Date().toISOString(),
      };
      const result = await SeekerRoadmapCollection.insertOne(doc);
      return res.status(201).json(serializeDoc({ _id: result.insertedId, ...doc }));
    } catch (error) {
      console.error("POST /seeker/roadmap failed:", error);
      return res.status(500).json({ error: "Failed to add roadmap item." });
    }
  });

  app.patch("/seeker/roadmap/:id", async (req, res) => {
    try {
      const id = getIdentity(req);
      if (!id.userId) return res.status(401).json({ error: "Missing seeker identity." });
      if (!ObjectId.isValid(req.params.id)) return res.status(400).json({ error: "Invalid roadmap ID." });
      const status = req.body?.status;
      if (!ALLOWED_ROADMAP_STATUSES.includes(status)) return res.status(400).json({ error: "Invalid status." });
      const _id = new ObjectId(req.params.id);
      const result = await SeekerRoadmapCollection.updateOne(
        { _id, seekerId: id.userId },
        { $set: { status } },
      );
      if (result.matchedCount === 0) return res.status(404).json({ error: "Roadmap item not found." });
      const updated = await SeekerRoadmapCollection.findOne({ _id });
      return res.json(serializeDoc(updated));
    } catch (error) {
      console.error("PATCH /seeker/roadmap/:id failed:", error);
      return res.status(500).json({ error: "Failed to update roadmap item." });
    }
  });

  app.post("/seeker/reminders", async (req, res) => {
    try {
      const id = getIdentity(req);
      if (!id.userId) return res.status(401).json({ error: "Missing seeker identity." });
      const title = typeof req.body?.title === "string" ? req.body.title.trim() : "";
      if (!title) return res.status(400).json({ error: "Reminder title is required." });
      const doc = {
        seekerId: id.userId,
        title,
        dueDate: typeof req.body?.dueDate === "string" ? req.body.dueDate : todayISO(),
        tag: typeof req.body?.tag === "string" ? req.body.tag : "Follow-up",
        done: false,
        createdAt: new Date().toISOString(),
      };
      const result = await SeekerRemindersCollection.insertOne(doc);
      return res.status(201).json(serializeDoc({ _id: result.insertedId, ...doc }));
    } catch (error) {
      console.error("POST /seeker/reminders failed:", error);
      return res.status(500).json({ error: "Failed to add reminder." });
    }
  });

  app.patch("/seeker/reminders/:id", async (req, res) => {
    try {
      const id = getIdentity(req);
      if (!id.userId) return res.status(401).json({ error: "Missing seeker identity." });
      if (!ObjectId.isValid(req.params.id)) return res.status(400).json({ error: "Invalid reminder ID." });
      const _id = new ObjectId(req.params.id);
      const existing = await SeekerRemindersCollection.findOne({ _id, seekerId: id.userId });
      if (!existing) return res.status(404).json({ error: "Reminder not found." });
      const done = typeof req.body?.done === "boolean" ? req.body.done : !existing.done;
      await SeekerRemindersCollection.updateOne({ _id }, { $set: { done } });
      return res.json(serializeDoc({ ...existing, done }));
    } catch (error) {
      console.error("PATCH /seeker/reminders/:id failed:", error);
      return res.status(500).json({ error: "Failed to update reminder." });
    }
  });

  app.delete("/seeker/reminders/:id", async (req, res) => {
    try {
      const id = getIdentity(req);
      if (!id.userId) return res.status(401).json({ error: "Missing seeker identity." });
      if (!ObjectId.isValid(req.params.id)) return res.status(400).json({ error: "Invalid reminder ID." });
      const _id = new ObjectId(req.params.id);
      const resDel = await SeekerRemindersCollection.deleteOne({ _id, seekerId: id.userId });
      if (resDel.deletedCount === 0) return res.status(404).json({ error: "Reminder not found." });
      return res.json({ deleted: true, id: req.params.id });
    } catch (error) {
      console.error("DELETE /seeker/reminders/:id failed:", error);
      return res.status(500).json({ error: "Failed to delete reminder." });
    }
  });

  app.post("/seeker/chat", async (req, res) => {
    try {
      const id = getIdentity(req);
      if (!id.userId) return res.status(401).json({ error: "Missing seeker identity." });
      const text = typeof req.body?.text === "string" ? req.body.text.trim() : "";
      if (!text) return res.status(400).json({ error: "Message text is required." });

      const t = nowTime();
      const userDoc = {
        ownerType: "seeker",
        ownerId: id.userId,
        role: "user",
        timestamp: t,
        text,
        citations: [],
        createdAt: new Date().toISOString(),
      };
      const uRes = await MessagesCollection.insertOne(userDoc);

      const [profileDoc, activeCv, appCount, roadmap] = await Promise.all([
        SeekerProfilesCollection.findOne({ seekerId: id.userId }),
        SeekerCvsCollection.findOne({ seekerId: id.userId, status: "Active" }),
        ApplicationsCollection.countDocuments({ seekerId: id.userId }),
        SeekerRoadmapCollection.find({ seekerId: id.userId }).toArray(),
      ]);

      const lower = text.toLowerCase();
      let reply = `You have ${appCount} tracked application(s) and ${roadmap.filter((r) => r.status === "In Progress").length} skill(s) in progress${activeCv ? `, with active CV ${activeCv.version}` : ""}.`;
      let citations = ["Live Workspace"];
      let createdReminder = null;

      if (lower.includes("reminder") || lower.includes("follow")) {
        const rDoc = {
          seekerId: id.userId,
          title: `Follow up: ${text.slice(0, 48)}`,
          dueDate: todayISO(),
          tag: "Follow-up",
          done: false,
          createdAt: new Date().toISOString(),
        };
        const rRes = await SeekerRemindersCollection.insertOne(rDoc);
        createdReminder = serializeDoc({ _id: rRes.insertedId, ...rDoc });
        reply = "I saved a follow-up reminder to your database list for today.";
        citations = ["Reminders"];
      } else if (lower.includes("skill") || lower.includes("roadmap") || lower.includes("gap")) {
        const gaps = roadmap
          .filter((r) => r.status !== "Completed")
          .map((r) => r.skill)
          .slice(0, 3);
        reply =
          gaps.length > 0
            ? `Your remaining roadmap focus skills are: ${gaps.join(", ")}.`
            : "Add skills to your Skill Roadmap to track learning progress.";
        citations = ["Skill Roadmap"];
      } else if (lower.includes("interview") || lower.includes("prep")) {
        const role = profileDoc?.profile?.targetRole || "your target role";
        reply = `For ${role} interviews, highlight measurable impact from your real projects and explain key technical trade-offs clearly.`;
        citations = ["Interview Prep"];
      }

      const aiDoc = {
        ownerType: "seeker",
        ownerId: id.userId,
        role: "assistant",
        timestamp: t,
        text: reply,
        citations,
        createdAt: new Date(Date.now() + 1).toISOString(),
      };
      const aRes = await MessagesCollection.insertOne(aiDoc);

      return res.status(201).json({
        messages: [
          serializeDoc({ _id: uRes.insertedId, ...userDoc }),
          serializeDoc({ _id: aRes.insertedId, ...aiDoc }),
        ],
        reminder: createdReminder,
      });
    } catch (error) {
      console.error("POST /seeker/chat failed:", error);
      return res.status(500).json({ error: "Failed to process chat message." });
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
