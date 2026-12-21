require("dotenv").config();

const express = require("express");
const mongoose = require("mongoose");
const axios = require("axios");
const jwt = require("jsonwebtoken");
const crypto = require("crypto");
const fs = require("fs");
const { exec } = require("child_process");
const cors = require("cors");
const { clerkMiddleware, requireAuth, clerkClient } = require("@clerk/express");

const app = express();
app.use(express.json());
app.use(cors());
app.use(clerkMiddleware());

/* ================= ENV ================= */

const {
  PORT = 5001,
  MONGO_URI,
  GITHUB_APP_ID,
  GITHUB_PRIVATE_KEY_PATH,
  GITHUB_WEBHOOK_SECRET,
  BASE_DOMAIN,
} = process.env;

const PRIVATE_KEY = fs.readFileSync(GITHUB_PRIVATE_KEY_PATH, "utf8");

/* ================= DB ================= */

mongoose.connect(MONGO_URI);

const Project = mongoose.model(
  "Project",
  new mongoose.Schema({
    repoName: String,
    repoFullName: String,
    installationId: {
      type: String,
      required: true
    },
    dockerImage: String,
    containerName: String,
    subdomain: String,
    lastDeployAt: Date,
    hasDeployed: { type: Boolean, default: false },
    hasDockerfile: { type: Boolean, default: false },
    userName: String,
    private: Boolean,
    status: { type: String, default: "stopped" },
    startedAt: { type: Date },
    createdAt: { type: Date, default: Date.now },
  })
);
const User = mongoose.model(
  "User",
  new mongoose.Schema({
    clerkUserId: { type: String, required: true, unique: true },
    email: String,
    name: String,
    githubInstallationId: String,
    githubUsername: String,
    plan: { type: String, default: "free" }, // free | pro | enterprise
    trialExpiresAt: Date,
    subscriptionExpiresAt: Date,
    isActive: { type: Boolean, default: true },
    createdAt: { type: Date, default: Date.now }
  })
);

const deploymentKeySchema = new mongoose.Schema({
  key: {
    type: String,
    required: true,
    unique: true
  },
  projectId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "Project"
  },
  createdAt: {
    type: Date,
    default: Date.now,
    expires: "7d"   // auto delete after 7 days
  }
});

const DeploymentKey = mongoose.model("DeploymentKey", deploymentKeySchema);

const InstallSession = mongoose.model(
  "InstallSession",
  new mongoose.Schema(
    {
      clerkUserId: {
        type: String,
        required: true,
        index: true,
      },
      createdAt: {
        type: Date,
        default: Date.now,
        expires: 600, // auto delete after 10 minutes
      },
    })
);


const ATLAS_WORKFLOW = `
name: Atlas Deploy

on:
  push:
    branches: [main]

jobs:
  deploy:
    runs-on: ubuntu-latest

    permissions:
      contents: read
      packages: write

    steps:
      - name: Checkout
        uses: actions/checkout@v4

      - name: Login to GHCR
        run: echo "\${{ secrets.GITHUB_TOKEN }}" | docker login ghcr.io -u \${{ github.actor }} --password-stdin

      - name: Build image
        run: docker build -t ghcr.io/\${{ github.repository }}:latest .

      - name: Push image
        run: docker push ghcr.io/\${{ github.repository }}:latest

      - name: Deploy to Atlas
        run: |
          curl -X POST https://run.atlas.in.net/deploy \
            -H "Content-Type: application/json" \
            -d '{
              "token": "{{DEPLOY_KEY}}",
              "domain": "{{CUSTOM_DOMAIN}}",
              "image": "ghcr.io/\${{ github.repository }}:latest",
              "name": "\${{ github.event.repository.name }}"
            }'
`;


/* ================= GitHub Auth ================= */

function generateAppJWT() {
  return jwt.sign(
    {
      iat: Math.floor(Date.now() / 1000) - 60,
      exp: Math.floor(Date.now() / 1000) + 600,
      iss: GITHUB_APP_ID,
    },
    PRIVATE_KEY,
    { algorithm: "RS256" }
  );
}

async function getInstallationToken(installationId) {
  const appJWT = generateAppJWT();

  const res = await axios.post(
    `https://api.github.com/app/installations/${installationId}/access_tokens`,
    {},
    {
      headers: {
        Authorization: `Bearer ${appJWT}`,
        Accept: "application/vnd.github+json",
      },
    }
  );

  return res.data.token;
}

/* ================= Auth Routes ================= */
app.get("/api/me", requireAuth(), async (req, res) => {
  const now = new Date();
  const trialEnd = new Date();
  trialEnd.setDate(now.getDate() + 10);

  try {
    const clerkUserId = req.auth.userId;

    // 1️⃣ Find user
    let user = await User.findOne({ clerkUserId });

    // 2️⃣ Create user if not exists
    if (!user) {
      const clerkUser = await clerkClient.users.getUser(clerkUserId);

      user = await User.create({
        clerkUserId,
        email: clerkUser.emailAddresses[0]?.emailAddress,
        name: clerkUser.firstName || "",
        plan: "free",
        trialExpiresAt: trialEnd,
      });
    }

    let totalDeployments = 0;
    let liveDeployments = 0;
    let deployingDeployments = 0;

    if (user.githubUsername) {

      totalDeployments = await Project.countDocuments({
        userName: user.githubUsername,
        hasDeployed: true
      });

      liveDeployments = await Project.countDocuments({
        userName: user.githubUsername,
        status: "live",
        hasDeployed: true
      });

      deployingDeployments = await Project.countDocuments({
        userName: user.githubUsername,
        status: "deploying",
        hasDeployed: true
      });

    }

    // 3️⃣ Return response
    res.json({
      id: user._id,
      clerkUserId: user.clerkUserId,
      email: user.email,
      name: user.name,
      plan: user.plan,
      expiry: user.trialExpiresAt,
      githubInstallationId: user.githubInstallationId,
      githubUsername: user.githubUsername,
      totalDeployments,
      liveDeployments,
      deployingDeployments
    });

  } catch (error) {
    console.error("Error in /api/me:", error);
    res.status(500).json({ error: "Internal server error" });
  }
});


/* ================= DOCKER CHECK ================= */

async function checkDockerfile(installationId, repoFullName) {
  const token = await getInstallationToken(installationId);

  try {
    await axios.get(
      `https://api.github.com/repos/${repoFullName}/contents/Dockerfile`,
      { headers: { Authorization: `token ${token}` } }
    );
    return true; // Dockerfile exists
  } catch (err) {
    if (err.response?.status === 404) return false; // Missing Dockerfile
    throw err; // Real error
  }
}

/* ================= CALLBACK ================= */

app.get("/github/callback", async (req, res) => {
  try {
    const { installation_id } = req.query;
    if (!installation_id)
      return res.status(400).send("Missing parameters");
    const token = await getInstallationToken(installation_id);
    const repos = await axios.get(
      "https://api.github.com/installation/repositories",
      { headers: { Authorization: `token ${token}` } }
    );
    const repo = repos.data.repositories; // All repos
    const userName = repo[0].full_name.split("/")[0]; // Fetch user name
    await Promise.all(
      repo.map(async (repositories) => {
        const repoFullName = repositories.full_name;
        const userName = repoFullName.split("/")[0];
        const repoName = repositories.name;
        const dockerImage = `ghcr.io/${repoFullName}:latest`;
        const containerName = `${repoName}`
          .toLowerCase()
          .replace(/[^a-z0-9-]/g, "");
        const private = repositories.private;
        const hasDockerfile = await checkDockerfile(
          installation_id,
          repoFullName
        );

        return Project.findOneAndUpdate(
          {
            installationId: installation_id,
            repoFullName,
            userName   // ensure it matches the same user
          },
          {
            $setOnInsert: {
              installationId: installation_id,
              repoName,
              repoFullName,
              dockerImage,
              containerName,
              hasDockerfile,
              userName,
              private
            }
          },
          {
            new: true,
            upsert: true
          }
        );
      })
    );

    try {
      const session = await InstallSession
        .findOne()
        .sort({ createdAt: -1 });
      const clerkUserId = session.clerkUserId;
      await User.findOneAndUpdate(
        { clerkUserId },
        {
          githubInstallationId: installation_id,
          githubUsername: userName
        },
        { upsert: true }
      );
    } catch (error) {
      console.log("Error finding user", error);
    }

    //  Redirect to frontend
    res.redirect(
      `${process.env.FRONTEND_URL}/repositories`
    );
  } catch (err) {
    console.error(err);
    res.status(500).send("GitHub callback failed");
  }
});

app.get("/projects/:userName", async (req, res) => {
  const { userName } = req.params;
  try {
    const data = await Project.find({ userName: userName });
    res.send(data);
  }
  catch (e) {
    res.send(e);
  }
})

app.get("/deployments/:userName", async (req, res) => {
  const { userName } = req.params;
  try {
    const data = await Project.find({
      userName: userName,
      hasDeployed: true
    });
    console.log(data);
    res.send(data);
  }
  catch (e) {
    res.send(e);
  }
})

app.get("/github/repos", async (req, res) => {
  try {
    const { installation_id } = req.query;
    if (!installation_id)
      return res.status(400).json({ error: "installation_id required" });

    const token = await getInstallationToken(installation_id);

    const repos = await axios.get(
      "https://api.github.com/installation/repositories",
      { headers: { Authorization: `token ${token}` } }
    );

    const simplified = repos.data.repositories.map((r) => ({
      id: r.id,
      name: r.name,
      fullName: r.full_name,
      private: r.private,
      defaultBranch: r.default_branch,
    }));

    res.json(simplified);
  } catch (err) {
    console.error(err.response?.data || err.message);
    res.status(500).json({ error: "Failed to fetch repos" });
  }
});

app.get("/projects/:id", async (req, res) => {
  try {
    const project = await Project.findById(req.params.id);

    if (!project) {
      return res.status(404).json({ error: "Project not found" });
    }

    res.json(project);
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});


/* ================= WEBHOOK VERIFY ================= */

function verifySignature(req) {
  const signature = req.headers["x-hub-signature-256"];
  if (!signature) return false;

  const hmac = crypto.createHmac("sha256", GITHUB_WEBHOOK_SECRET);
  const digest = "sha256=" + hmac.update(JSON.stringify(req.body)).digest("hex");

  return crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(digest));
}

/* ================= WEBHOOK DEPLOY ================= */

app.post("/github/webhook", async (req, res) => {
  try {
    if (!verifySignature(req)) return res.status(401).send("Invalid signature");

    if (req.body.ref !== "refs/heads/main")
      return res.send("Ignored: not main branch");

    const repoFullName = req.body.repository.full_name;

    const project = await Project.findOne({ repoFullName });
    if (!project) return res.send("Project not found");

    const cmd = `
docker pull ${project.dockerImage} &&
docker rm -f ${project.containerName} || true &&
docker run -d \
  --name ${project.containerName} \
  --network traefik_default \
  -l "traefik.enable=true" \
  -l "traefik.http.routers.${project.containerName}.rule=Host(\`${project.subdomain}\`)" \
  -l "traefik.http.routers.${project.containerName}.entrypoints=websecure" \
  -l "traefik.http.routers.${project.containerName}.tls.certresolver=le" \
  ${project.dockerImage}
`;

    exec(cmd);

    project.lastDeployAt = new Date();
    project.status = "running";
    await project.save();

    res.send("🚀 Deployed");
  } catch (err) {
    console.error(err);
    res.status(500).send("Webhook error");
  }
});

app.post("/projects", async (req, res) => {
  try {
    const { installationId, repoName, repoFullName, defaultBranch } = req.body;

    if (!installationId || !repoFullName)
      return res.status(400).json({ error: "Missing fields" });

    const dockerImage = `ghcr.io/${repoFullName}:latest`;
    const containerName = repoName.toLowerCase().replace(/[^a-z0-9-]/g, "");
    const subdomain = `${containerName}.${process.env.BASE_DOMAIN}`;

    const project = await Project.create({
      installationId,
      repoName,
      repoFullName,
      dockerImage,
      containerName,
      subdomain,
      status: "stopped",
    });

    res.json(project);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Project creation failed" });
  }
});

app.post("/projects/:id/add-config", async (req, res) => {
  try {
    const project = await Project.findById(req.params.id);
    if (!project) return res.status(404).json({ error: "Project not found" });

    const token = await getInstallationToken(project.installationId);

    // generate secure deployment key
    const deployKey =
      "deploy_" + crypto.randomBytes(16).toString("hex");

    // store in DB (auto expires in 7 days)
    await DeploymentKey.create({
      key: deployKey,
      projectId: project._id,
    });

    // inject key into workflow
    let workflowContent = ATLAS_WORKFLOW.replace(
      "{{DEPLOY_KEY}}",
      deployKey
    );

    workflowContent = workflowContent.replace(
      "{{CUSTOM_DOMAIN}}",
      project.subdomain
    );

    const path = ".github/workflows/atlas-deploy.yml";

    let sha = null;

    // check if workflow already exists
    try {
      const existingFile = await axios.get(
        `https://api.github.com/repos/${project.repoFullName}/contents/${path}`,
        {
          headers: {
            Authorization: `token ${token}`,
            Accept: "application/vnd.github+json"
          }
        }
      );

      sha = existingFile.data.sha;
    } catch (err) {
      if (err.response?.status !== 404) {
        throw err;
      }
    }

    // create or replace workflow
    await axios.put(
      `https://api.github.com/repos/${project.repoFullName}/contents/${path}`,
      {
        message: sha
          ? "Update Atlas deployment workflow"
          : "Add Atlas deployment workflow",
        content: Buffer.from(workflowContent).toString("base64"),
        branch: "main",
        ...(sha && { sha })
      },
      {
        headers: {
          Authorization: `token ${token}`,
          Accept: "application/vnd.github+json"
        }
      }
    );

    await Project.findByIdAndUpdate(
      project._id,
      {
        status: "deploying",
        hasDeployed: true
      }
    );

    res.json({
      success: true,
      projectid: req.params.id,
      deployKey
    });

  } catch (err) {
    console.error(err.response?.data || err.message);
    res.status(500).json({ error: "Failed to add deployment config" });
  }
});

app.post("/github/install", async (req, res) => {
  const clerkUserId = req.auth.userId;
  console.log(clerkUserId);
  try {
    await InstallSession.create({
      clerkUserId,
      createdAt: new Date()
    });
  } catch (error) {
    console.log("Error occured while adding sessions", error);
  }
  const installUrl =
    "https://github.com/apps/cedar-atlas-deployment-tool/installations/new";
  res.json({ installUrl });
});



/* ================= HEALTH ================= */

app.get("/health", (_, res) => res.send("OK"));

/* ================= START ================= */

app.listen(PORT, () => {
  console.log(`🚀 Atlas GitHub Dev Service running on ${PORT}`);
});
