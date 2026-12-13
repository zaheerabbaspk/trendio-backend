import { Router } from 'express';
import { endLiveSession, getActiveLiveSessions, joinLiveSession, sendLiveComment, startLiveSession } from '../controllers/livekit.controller';
import { requireFirebaseAuth } from '../controllers/livekit-auth';

const router = Router();

router.get('/sessions', getActiveLiveSessions);
router.post('/sessions', requireFirebaseAuth, startLiveSession);
router.post('/sessions/:sessionId/join', requireFirebaseAuth, joinLiveSession);
router.post('/sessions/:sessionId/end', requireFirebaseAuth, endLiveSession);
router.post('/sessions/:sessionId/comments', requireFirebaseAuth, sendLiveComment);

export default router;
