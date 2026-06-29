import { redirect } from "next/navigation";

export default async function CanvasRedirectPage({
  params,
}: {
  params: Promise<{ roomId: string }>;
}) {
  const { roomId } = await params;
  redirect(`/room/${roomId}`);
}
