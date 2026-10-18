import cors from "cors";
import express, { type Express } from "express";
import jwt from "jsonwebtoken";
import { JWT_SECRET } from "@repo/backend-common/config";
import {
  CreateRoomSchema,
  CreateUserSchema,
  SignInSchema,
} from "@repo/common/types";
import { prismaClient, type PrismaClient } from "@repo/db/client";
import { createAuthMiddleware, type AuthRequest } from "./middleware";
import { hashPassword, verifyPassword } from "./password";

export interface HttpAppDeps {
  prisma?: PrismaClient;
  jwtSecret?: string;
}

export function createHttpApp(deps: HttpAppDeps = {}): Express {
  const prisma = deps.prisma ?? prismaClient;
  const jwtSecret = deps.jwtSecret ?? JWT_SECRET;
  const auth = createAuthMiddleware(jwtSecret);

  const app = express();
  app.use(express.json());
  app.use(cors());

  app.get("/health", (_req, res) => {
    res.json({ ok: true, service: "http-backend" });
  });

  app.post("/signup", async (req, res) => {
    const parsedData = CreateUserSchema.safeParse(req.body);
    if (!parsedData.success) {
      res.status(400).json({
        message: "Invalid input",
        issues: parsedData.error.flatten(),
      });
      return;
    }

    const hashedPassword = await hashPassword(parsedData.data.password);
    try {
      const user = await prisma.user.create({
        data: {
          email: parsedData.data.username,
          password: hashedPassword,
          name: parsedData.data.name,
          photo: "",
        },
        select: {
          id: true,
          email: true,
          name: true,
        },
      });

      const token = jwt.sign({ userId: user.id }, jwtSecret, {
        expiresIn: "7d",
      });

      res.status(201).json({
        userId: user.id,
        token,
        user,
      });
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        res.status(409).json({
          message: "User already exists with this username",
        });
        return;
      }
      console.error("Signup failed", error);
      res.status(500).json({ message: "Could not create user" });
    }
  });

  app.post("/signin", async (req, res) => {
    const parsedData = SignInSchema.safeParse(req.body);
    if (!parsedData.success) {
      res.status(400).json({
        message: "Invalid input",
      });
      return;
    }

    const user = await prisma.user.findUnique({
      where: { email: parsedData.data.username },
    });

    if (!user || !(await verifyPassword(parsedData.data.password, user.password))) {
      res.status(403).json({
        message: "Invalid credentials",
      });
      return;
    }

    const token = jwt.sign({ userId: user.id }, jwtSecret, {
      expiresIn: "7d",
    });

    res.json({
      token,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
      },
    });
  });

  app.get("/me", auth, async (req: AuthRequest, res) => {
    if (!req.userId) {
      res.status(401).json({ message: "Unauthorized" });
      return;
    }
    const user = await prisma.user.findUnique({
      where: { id: req.userId },
      select: { id: true, email: true, name: true, createdAt: true },
    });
    if (!user) {
      res.status(404).json({ message: "User not found" });
      return;
    }
    res.json({ user });
  });

  app.get("/rooms", async (_req, res) => {
    try {
      const rooms = await prisma.room.findMany({
        orderBy: { createdAt: "desc" },
        take: 20,
        select: {
          id: true,
          slug: true,
          createdAt: true,
        },
      });
      res.json({ rooms });
    } catch {
      res.status(500).json({ rooms: [], message: "Could not list rooms" });
    }
  });

  app.post("/room", auth, async (req: AuthRequest, res) => {
    const parsedData = CreateRoomSchema.safeParse(req.body);
    if (!parsedData.success) {
      res.status(400).json({
        message: "Invalid input",
      });
      return;
    }

    if (!req.userId) {
      res.status(401).json({ message: "Unauthorized" });
      return;
    }

    try {
      const room = await prisma.room.create({
        data: {
          slug: parsedData.data.name,
          adminId: req.userId,
        },
        select: {
          id: true,
          slug: true,
          createdAt: true,
          adminId: true,
        },
      });

      res.status(201).json({
        roomId: room.id,
        room,
      });
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        res.status(409).json({
          message: "Room already exists with this name",
        });
        return;
      }
      console.error("Room creation failed", error);
      res.status(500).json({ message: "Could not create room" });
    }
  });

  app.get("/room/:slug", async (req, res) => {
    const room = await prisma.room.findUnique({
      where: { slug: req.params.slug },
      select: { id: true, slug: true, createdAt: true, adminId: true },
    });

    if (!room) {
      res.status(404).json({ room: null, message: "Room not found" });
      return;
    }

    res.json({ room });
  });

  app.get("/boards/:roomKey", async (req, res) => {
    const roomKey = req.params.roomKey;
    const [snap, walOpCount, maxOp] = await Promise.all([
      prisma.boardSnapshot.findUnique({ where: { roomKey } }),
      prisma.boardOp.count({ where: { roomKey } }),
      prisma.boardOp.findFirst({
        where: { roomKey },
        orderBy: { seq: "desc" },
        select: { seq: true },
      }),
    ]);

    if (!snap && walOpCount === 0) {
      res.json({
        roomKey,
        exists: false,
        versionSeq: 0,
        walOpCount: 0,
        doc: {},
        shapeCount: 0,
      });
      return;
    }

    const doc = ((snap?.data ?? {}) as Record<string, unknown>);
    res.json({
      roomKey,
      exists: true,
      versionSeq: Math.max(snap?.versionSeq ?? 0, maxOp?.seq ?? 0),
      snapshotSeq: snap?.versionSeq ?? 0,
      walOpCount,
      updatedAt: snap?.updatedAt ?? null,
      shapeCount: Object.keys(doc).length,
      doc,
    });
  });

  return app;
}

function isUniqueConstraintError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "P2002"
  );
}
