import { Router, type Request, type Response, type NextFunction } from 'express';
import { getDriver } from '../db.js';
import { requireAuth, requireDirectSession } from '../middleware/auth.js';
import {
  DELIVERY_MESSAGE_ID, DELIVERY_RECEIPT, DELIVERY_WINDOW_MS,
  getDeliveryDiagnostics, recordClientDelivery,
} from '../services/deliveryDiagnostics.js';

const router = Router();
router.use((_req: Request, res: Response, next: NextFunction) => {
  res.set('Cache-Control', 'no-store');
  next();
}, requireAuth, requireDirectSession);

async function visibleMessage(userId: string, messageId: string) {
  const session = getDriver().session();
  try {
    const result = await session.run(`
      MATCH (m:Message {id: $messageId})
      WHERE m.deletedAt IS NULL
      MATCH (u:User {id: $userId})-[:PARTICIPATES_IN]->(c:Conversation {id: m.conversationId})
      WHERE NOT (coalesce(c.type, '') = 'direct' AND EXISTS {
        MATCH (other:User)-[:PARTICIPATES_IN]->(c)
        WHERE other.id <> $userId AND (other)-[:BLOCKED]->(u)
      })
      RETURN c.id AS conversationId, toString(m.createdAt) AS createdAt
      LIMIT 1
    `, { userId, messageId });
    const row = result.records[0];
    if (row) return {
      subject: { userId, messageId, conversationId: row.get('conversationId') as string },
      createdAt: row.get('createdAt') as string | null,
    };
  } finally {
    await session.close();
  }
}

function unavailable(res: Response) {
  res.status(404).json({ error: 'Delivery evidence unavailable' });
}

router.get('/:messageId', async (req, res) => {
  const { messageId } = req.params;
  if (!DELIVERY_MESSAGE_ID.test(messageId)) { unavailable(res); return; }

  try {
    const userId = req.user!.userId;
    const message = await visibleMessage(userId, messageId);
    if (!message) { unavailable(res); return; }
    res.json({
      messageId,
      serverAcceptance: { status: 'persisted', createdAt: message.createdAt },
      ...getDeliveryDiagnostics(message.subject),
      telemetryWindowSeconds: DELIVERY_WINDOW_MS / 1000,
    });
  } catch {
    res.status(500).json({ error: 'Could not load delivery evidence' });
  }
});

router.post('/:messageId', async (req, res) => {
  const { messageId } = req.params;
  const { receipt, observation } = req.body || {};
  if (!DELIVERY_MESSAGE_ID.test(messageId) || typeof receipt !== 'string' || !DELIVERY_RECEIPT.test(receipt)
      || (observation !== 'native_foreground' && observation !== 'native_tap')
      || Object.keys(req.body).length !== 2) {
    res.status(400).json({ error: 'Invalid delivery report' });
    return;
  }

  try {
    const userId = req.user!.userId;
    const message = await visibleMessage(userId, messageId);
    if (!message || !recordClientDelivery(message.subject, receipt, observation)) {
      unavailable(res);
      return;
    }
    res.status(204).end();
  } catch {
    res.status(500).json({ error: 'Could not record delivery evidence' });
  }
});

export default router;
