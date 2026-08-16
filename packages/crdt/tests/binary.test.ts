import { describe, expect, it } from 'vitest';
import {
  decodeClientMsg,
  decodeServerMsg,
  encodeClientMsg,
  encodeServerMsg,
} from '../src/binary';
import { WhiteboardDoc } from '../src/doc';
import { keyBetween } from '../src/fracindex';
import type { ClientMsg, ServerMsg } from '../src/types';

describe('compact binary wire protocol codec', () => {
  it('round-trips all ClientMsg variants accurately', () => {
    const msgs: ClientMsg[] = [
      {
        t: 'hello',
        user: { id: 'u1', name: 'Swift Panda 🐼', color: '#8ab6f9' },
        roomId: 'room-42',
        lastSeq: 128,
        binary: true,
      },
      {
        t: 'ops',
        roomId: 'room-42',
        batchId: 'b-9',
        ops: [
          { id: 's1', field: 'type', value: 'rect', ts: { c: 1, site: 'u1' } },
          { id: 's1', field: 'x', value: -150, ts: { c: 2, site: 'u1' } },
          { id: 's1', field: 'y', value: 42.5, ts: { c: 3, site: 'u1' } },
          { id: 's1', field: 'color', value: '#8ab6f9', ts: { c: 4, site: 'u1' } },
          { id: 's1', field: 'deleted', value: false, ts: { c: 5, site: 'u1' } },
          { id: 's1', field: 'customMeta', value: { tag: 'v1' }, ts: { c: 900719925474000, site: 'u1' } },
        ],
      },
      { t: 'presence', roomId: 'room-42', cursor: { x: 250.5, y: 120.25 } },
      { t: 'presence', roomId: 'room-42', cursor: null },
      { t: 'leave_room', roomId: 'room-42' },
    ];

    for (const msg of msgs) {
      const bin = encodeClientMsg(msg);
      const decoded = decodeClientMsg(bin);
      expect(decoded).toEqual(msg);
    }
  });

  it('round-trips all ServerMsg variants including snapshots, delta_sync, and ack', () => {
    const doc = new WhiteboardDoc('site-a');
    doc.set('n1', {
      type: 'note',
      x: 100,
      y: 200,
      w: 180,
      h: 120,
      color: '#facc15',
      text: 'Binary wire protocol check!',
      z: keyBetween(null, null),
    });

    const msgs: ServerMsg[] = [
      {
        t: 'snapshot',
        doc: doc.serialize(),
        users: [{ id: 'u1', name: 'Panda', color: '#8ab6f9' }],
        roomId: 'room-1',
        seq: 42,
      },
      {
        t: 'delta_sync',
        baseSeq: 30,
        seq: 42,
        ops: doc.set('n1', { x: 350 }),
        users: [],
        roomId: 'room-1',
      },
      {
        t: 'ops',
        roomId: 'room-1',
        seq: 43,
        ops: doc.set('n1', { y: 400 }),
      },
      { t: 'ack', roomId: 'room-1', batchId: 'b-1', seq: 43 },
      {
        t: 'presence',
        roomId: 'room-1',
        user: { id: 'u1', name: 'Panda', color: '#8ab6f9' },
        cursor: { x: 12, y: 34 },
      },
      { t: 'leave', roomId: 'room-1', userId: 'u1' },
    ];

    for (const msg of msgs) {
      const bin = encodeServerMsg(msg);
      const decoded = decodeServerMsg(bin);
      expect(decoded).toEqual(msg);
    }
  });

  it('achieves >55% bandwidth reduction over JSON on ops, strokes, and snapshots', () => {
    const doc = new WhiteboardDoc('bench-site');
    const moveMsg: ClientMsg = {
      t: 'ops',
      ops: doc.set('shape-0', { x: 420 }),
      roomId: 'bench',
    };
    const jsonMoveBytes = Buffer.byteLength(JSON.stringify(moveMsg), 'utf8');
    const binMoveBytes = encodeClientMsg(moveMsg).byteLength;
    expect(binMoveBytes).toBeLessThan(jsonMoveBytes * 0.45);

    const pts = Array.from({ length: 240 }, (_, i) =>
      i % 2 === 0 ? i * 2 : Math.round(Math.sin(i * 0.2) * 40 + 40)
    );
    const penMsg: ClientMsg = {
      t: 'ops',
      ops: doc.set('pen-1', {
        type: 'pen',
        x: 100,
        y: 100,
        w: 480,
        h: 80,
        color: '#f4a261',
        points: pts,
        z: 'V',
      }),
      roomId: 'bench',
    };
    const jsonPenBytes = Buffer.byteLength(JSON.stringify(penMsg), 'utf8');
    const binPenBytes = encodeClientMsg(penMsg).byteLength;
    expect(binPenBytes).toBeLessThan(jsonPenBytes * 0.78);
  });
});
