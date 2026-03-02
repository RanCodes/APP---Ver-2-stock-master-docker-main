import express from "express";
import { createServer as createViteServer } from "vite";
import Database from "better-sqlite3";
import path from "path";
import fs from "fs";
import multer from "multer";

const app = express();
const PORT = 3000;

// Database setup
const dataDir = path.join(process.cwd(), "data");
if (!fs.existsSync(dataDir)) {
  fs.mkdirSync(dataDir, { recursive: true });
}

function ensureDatabase(dbPath: string) {
  let db = new Database(dbPath);

  try {
    db.exec("PRAGMA journal_mode = WAL;");
  } catch (error: any) {
    if (error?.code !== "SQLITE_NOTADB") {
      throw error;
    }

    db.close();
    const corruptedPath = `${dbPath}.corrupt-${Date.now()}`;
    fs.renameSync(dbPath, corruptedPath);
    console.warn(`Invalid database file detected. Backed up to ${corruptedPath}`);

    db = new Database(dbPath);
    db.exec("PRAGMA journal_mode = WAL;");
  }

  return db;
}

const dbPath = path.join(dataDir, "stock.db");
const db = ensureDatabase(dbPath);
db.exec(`
  CREATE TABLE IF NOT EXISTS products (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sku TEXT,
    name TEXT,
    quantity INTEGER,
    notes TEXT,
    photo_front TEXT,
    photo_back TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS config (
    key TEXT PRIMARY KEY,
    value TEXT
  );
`);

const hasColumn = (table: string, column: string) => {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return columns.some((c) => c.name === column);
};

if (!hasColumn("products", "photo_front_drive_id")) {
  db.exec("ALTER TABLE products ADD COLUMN photo_front_drive_id TEXT");
}
if (!hasColumn("products", "photo_back_drive_id")) {
  db.exec("ALTER TABLE products ADD COLUMN photo_back_drive_id TEXT");
}

// Ensure uploads directory exists
const uploadsDir = path.join(process.cwd(), "uploads");
if (!fs.existsSync(uploadsDir)) {
  fs.mkdirSync(uploadsDir);
}

// Multer setup for photos
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, "uploads/");
  },
  filename: (req, file, cb) => {
    const uniqueSuffix = Date.now() + "-" + Math.round(Math.random() * 1e9);
    cb(null, file.fieldname + "-" + uniqueSuffix + path.extname(file.originalname));
  },
});
const upload = multer({ storage });

app.use(express.json({ limit: "50mb" }));
app.use("/uploads", express.static("uploads"));

const getConfigValue = (key: string) => {
  const row = db.prepare("SELECT value FROM config WHERE key = ?").get(key) as { value: string } | undefined;
  return row?.value || "";
};

const getDriveFolderId = () => {
  const driveLink = getConfigValue("driveLink");
  const manualFolderId = getConfigValue("driveFolderId");
  if (manualFolderId) return manualFolderId;

  const folderMatch = driveLink.match(/\/folders\/([a-zA-Z0-9_-]+)/) || driveLink.match(/[?&]id=([a-zA-Z0-9_-]+)/);
  return folderMatch?.[1] || "";
};

const getDriveAccessToken = () => getConfigValue("driveAccessToken") || process.env.GOOGLE_DRIVE_ACCESS_TOKEN || "";

const driveImageUrl = (fileId: string) => `https://drive.google.com/uc?export=view&id=${fileId}`;

const uploadFileToDrive = async (file: Express.Multer.File) => {
  const accessToken = getDriveAccessToken();
  const folderId = getDriveFolderId();

  if (!accessToken || !folderId) {
    return null;
  }

  const metadata = {
    name: file.filename,
    parents: [folderId],
  };

  const boundary = `stockmaster-${Date.now()}`;
  const fileBuffer = fs.readFileSync(file.path);

  const preamble = `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n`;
  const fileHeader = `--${boundary}\r\nContent-Type: ${file.mimetype || "image/jpeg"}\r\n\r\n`;
  const ending = `\r\n--${boundary}--`;

  const body = Buffer.concat([
    Buffer.from(preamble, "utf-8"),
    Buffer.from(fileHeader, "utf-8"),
    fileBuffer,
    Buffer.from(ending, "utf-8"),
  ]);

  const uploadRes = await fetch("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": `multipart/related; boundary=${boundary}`,
    },
    body,
  });

  if (!uploadRes.ok) {
    const errorText = await uploadRes.text();
    throw new Error(`Drive upload failed: ${uploadRes.status} ${errorText}`);
  }

  const uploadJson = (await uploadRes.json()) as { id: string };

  await fetch(`https://www.googleapis.com/drive/v3/files/${uploadJson.id}/permissions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ role: "reader", type: "anyone" }),
  });

  return {
    fileId: uploadJson.id,
    imageUrl: driveImageUrl(uploadJson.id),
  };
};

const deleteDriveFile = async (fileId: string | null | undefined) => {
  if (!fileId) return;
  const accessToken = getDriveAccessToken();
  if (!accessToken) return;

  try {
    await fetch(`https://www.googleapis.com/drive/v3/files/${fileId}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${accessToken}` },
    });
  } catch (error) {
    console.error("Error deleting Drive file", fileId, error);
  }
};

const deleteLocalUploadByUrl = (url: string | null | undefined) => {
  if (!url || !url.startsWith("/uploads/")) return;
  const targetPath = path.join(process.cwd(), url.replace("/", ""));
  if (fs.existsSync(targetPath)) {
    fs.unlinkSync(targetPath);
  }
};

const persistPhoto = async (file: Express.Multer.File | undefined) => {
  if (!file) return { photoUrl: null, driveId: null };

  try {
    const driveFile = await uploadFileToDrive(file);
    if (driveFile) {
      fs.unlinkSync(file.path);
      return { photoUrl: driveFile.imageUrl, driveId: driveFile.fileId };
    }
  } catch (error) {
    console.error("Drive upload failed, using local file:", error);
  }

  return { photoUrl: `/uploads/${file.filename}`, driveId: null };
};

// API Routes
app.get("/api/products", (req, res) => {
  const products = db.prepare("SELECT * FROM products ORDER BY created_at DESC").all();
  res.json(products);
});

app.get("/api/products/sku/:sku", (req, res) => {
  const product = db.prepare("SELECT * FROM products WHERE sku = ?").get(req.params.sku);
  res.json(product || null);
});

app.post(
  "/api/products",
  upload.fields([
    { name: "photoFront", maxCount: 1 },
    { name: "photoBack", maxCount: 1 },
  ]),
  async (req, res) => {
    const { sku, name, quantity, notes, updateExisting } = req.body;
    const files = req.files as { [fieldname: string]: Express.Multer.File[] };

    const frontFile = files?.photoFront?.[0];
    const backFile = files?.photoBack?.[0];
    const frontPersisted = await persistPhoto(frontFile);
    const backPersisted = await persistPhoto(backFile);

    if (sku && updateExisting === "true") {
      const existing = db.prepare("SELECT * FROM products WHERE sku = ?").get(sku) as any;
      if (existing) {
        if (frontPersisted.photoUrl && existing.photo_front) {
          deleteLocalUploadByUrl(existing.photo_front);
          await deleteDriveFile(existing.photo_front_drive_id);
        }
        if (backPersisted.photoUrl && existing.photo_back) {
          deleteLocalUploadByUrl(existing.photo_back);
          await deleteDriveFile(existing.photo_back_drive_id);
        }

        db.prepare(
          "UPDATE products SET quantity = quantity + ?, notes = ?, photo_front = COALESCE(?, photo_front), photo_back = COALESCE(?, photo_back), photo_front_drive_id = COALESCE(?, photo_front_drive_id), photo_back_drive_id = COALESCE(?, photo_back_drive_id) WHERE id = ?"
        ).run(
          parseInt(quantity) || 0,
          notes || existing.notes,
          frontPersisted.photoUrl,
          backPersisted.photoUrl,
          frontPersisted.driveId,
          backPersisted.driveId,
          existing.id
        );

        return res.json({ id: existing.id, success: true, updated: true });
      }
    }

    const info = db
      .prepare(
        "INSERT INTO products (sku, name, quantity, notes, photo_front, photo_back, photo_front_drive_id, photo_back_drive_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
      )
      .run(
        sku || null,
        name || null,
        parseInt(quantity) || 0,
        notes || null,
        frontPersisted.photoUrl,
        backPersisted.photoUrl,
        frontPersisted.driveId,
        backPersisted.driveId
      );

    res.json({ id: info.lastInsertRowid, success: true });
  }
);

app.put(
  "/api/products/:id",
  upload.fields([
    { name: "photoFront", maxCount: 1 },
    { name: "photoBack", maxCount: 1 },
  ]),
  async (req, res) => {
    const { sku, name, quantity, notes } = req.body;
    const files = req.files as { [fieldname: string]: Express.Multer.File[] };

    const existing = db.prepare("SELECT * FROM products WHERE id = ?").get(req.params.id) as any;
    if (!existing) {
      return res.status(404).json({ error: "Producto no encontrado" });
    }

    const frontFile = files?.photoFront?.[0];
    const backFile = files?.photoBack?.[0];

    const frontPersisted = await persistPhoto(frontFile);
    const backPersisted = await persistPhoto(backFile);

    if (frontPersisted.photoUrl && existing.photo_front) {
      deleteLocalUploadByUrl(existing.photo_front);
      await deleteDriveFile(existing.photo_front_drive_id);
    }
    if (backPersisted.photoUrl && existing.photo_back) {
      deleteLocalUploadByUrl(existing.photo_back);
      await deleteDriveFile(existing.photo_back_drive_id);
    }

    const query = `
      UPDATE products 
      SET sku = ?, name = ?, quantity = ?, notes = ?, 
          photo_front = COALESCE(?, photo_front), 
          photo_back = COALESCE(?, photo_back),
          photo_front_drive_id = COALESCE(?, photo_front_drive_id),
          photo_back_drive_id = COALESCE(?, photo_back_drive_id)
      WHERE id = ?
    `;

    db.prepare(query).run(
      sku,
      name,
      quantity,
      notes,
      frontPersisted.photoUrl,
      backPersisted.photoUrl,
      frontPersisted.driveId,
      backPersisted.driveId,
      req.params.id
    );
    res.json({ success: true });
  }
);

app.delete("/api/products/:id/photos/:side", async (req, res) => {
  const { id, side } = req.params;
  if (side !== "front" && side !== "back") {
    return res.status(400).json({ error: "Lado inválido" });
  }

  const product = db.prepare("SELECT * FROM products WHERE id = ?").get(id) as any;
  if (!product) return res.status(404).json({ error: "Producto no encontrado" });

  const photoField = side === "front" ? "photo_front" : "photo_back";
  const driveIdField = side === "front" ? "photo_front_drive_id" : "photo_back_drive_id";

  deleteLocalUploadByUrl(product[photoField]);
  await deleteDriveFile(product[driveIdField]);

  db.prepare(`UPDATE products SET ${photoField} = NULL, ${driveIdField} = NULL WHERE id = ?`).run(id);
  res.json({ success: true });
});

app.delete("/api/products/:id", async (req, res) => {
  const product = db.prepare("SELECT * FROM products WHERE id = ?").get(req.params.id) as any;
  if (product) {
    deleteLocalUploadByUrl(product.photo_front);
    deleteLocalUploadByUrl(product.photo_back);
    await deleteDriveFile(product.photo_front_drive_id);
    await deleteDriveFile(product.photo_back_drive_id);
  }
  db.prepare("DELETE FROM products WHERE id = ?").run(req.params.id);
  res.json({ success: true });
});

app.get("/api/config", (req, res) => {
  const config = db.prepare("SELECT * FROM config").all();
  const configMap = config.reduce((acc: any, curr: any) => {
    acc[curr.key] = curr.value;
    return acc;
  }, {});
  res.json(configMap);
});

app.post("/api/config", (req, res) => {
  const { driveLink, locked, driveAccessToken, driveFolderId } = req.body;

  db.prepare("INSERT OR REPLACE INTO config (key, value) VALUES (?, ?)").run("driveLink", driveLink || "");
  db.prepare("INSERT OR REPLACE INTO config (key, value) VALUES (?, ?)").run("locked", locked ? "true" : "false");
  if (typeof driveAccessToken === "string") {
    db.prepare("INSERT OR REPLACE INTO config (key, value) VALUES (?, ?)").run("driveAccessToken", driveAccessToken);
  }
  if (typeof driveFolderId === "string") {
    db.prepare("INSERT OR REPLACE INTO config (key, value) VALUES (?, ?)").run("driveFolderId", driveFolderId);
  }

  res.json({ success: true });
});

app.get("/api/export/db", (req, res) => {
  const dbPath = path.join(dataDir, "stock.db");
  if (!fs.existsSync(dbPath)) {
    return res.status(404).send("No hay base de datos para exportar");
  }

  res.download(dbPath, "stock.db");
});

app.get("/api/export", (req, res) => {
  const products = db.prepare("SELECT * FROM products ORDER BY created_at DESC").all();

  if (products.length === 0) {
    return res.status(404).send("No hay datos para exportar");
  }

  const headers = ["ID", "SKU", "Nombre", "Cantidad", "Notas", "Foto Frontal", "Foto Trasera", "Fecha"];
  const rows = (products as any[]).map((p) => [
    p.id,
    p.sku,
    p.name,
    p.quantity,
    p.notes,
    p.photo_front || "",
    p.photo_back || "",
    p.created_at,
  ]);

  const csvContent = [headers.join(","), ...rows.map((row) => row.map((val) => `"${val}"`).join(","))].join("\n");

  res.setHeader("Content-Type", "text/csv");
  res.setHeader("Content-Disposition", "attachment; filename=stock_report.csv");
  res.send(csvContent);
});

async function startServer() {
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    app.use(express.static("dist"));
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
}

startServer();
