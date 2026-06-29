import { z } from "zod";

export const CreateUserSchema = z.object({
  username: z.string().trim().min(3).max(100),
  password: z.string().min(6).max(100),
  name: z.string().trim().min(1).max(50),
});

export const SignInSchema = z.object({
  username: z.string().trim().min(3).max(100),
  password: z.string().min(6).max(100),
});

export const CreateRoomSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1)
    .max(50)
    .regex(/^[a-zA-Z0-9_-]+$/, "Room slug must use letters, numbers, '-' or '_'"),
});

export type CreateUserInput = z.infer<typeof CreateUserSchema>;
export type SignInInput = z.infer<typeof SignInSchema>;
export type CreateRoomInput = z.infer<typeof CreateRoomSchema>;
