import { Whiteboard } from "../../../components/Whiteboard";

export default async function RoomPage({
  params,
}: {
  params: Promise<{ roomId: string }>;
}) {
  const { roomId } = await params;
  return <Whiteboard roomId={roomId} />;
}
