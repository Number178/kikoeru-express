import express from 'express';
const router = express.Router();
import auth from './auth';
import credentials from './credentials';
import version from './version';
import config from './config';
import media from './media';
import review from './review';
import play_histroy from './play_histroy';
import playlists from './playlists';
import translate from './translate';
import edit from './edit';
import syncer from './syncer';
import metadata from './metadata';
import scan from './scan';
import browse from './browse';
import caniuse from './caniuse';
import workFiles from './workFiles';

// Health check endpoint
router.get('/health', (req: express.Request, res: express.Response) => {
  res.send('OK');
});

// Eliminate error message from old PWA
// Will be deleted in the future
router.get('/me', (req: express.Request, res: express.Response) => {
  res.redirect('/api/auth/me');
});

router.use('/auth', auth);
router.use('/credentials', credentials);
router.use('/version', version);
router.use('/config', config);
router.use('/media', media);
router.use('/review', review);
router.use('/histroy', play_histroy);
router.use('/playlists', playlists);
router.use('/lyric', translate);
router.use('/edit', edit);
router.use('/syncer', syncer);
router.use('/scan', scan);
router.use('/browse', browse);
router.use('/caniuse', caniuse);
router.use('/files', workFiles);
router.use('/', metadata);

export default router;
