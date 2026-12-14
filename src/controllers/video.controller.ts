import { Request, Response } from 'express';
import fs from 'fs';
import path from 'path';
import multer from 'multer';
import { createClient } from '@supabase/supabase-js';

// ── Multer (local file fallback) ──────────────────────────
const storage = multer.diskStorage({
    destination: (req, file, cb) => {
        try {
            const dest = path.resolve('uploads');
            if (!fs.existsSync(dest)) fs.mkdirSync(dest, { recursive: true });
            cb(null, dest);
        } catch (e) { cb(e as Error, ''); }
    },
    filename: (req, file, cb) => {
        const ext = path.extname(file.originalname) || '.mp4';
        cb(null, `toko-${Date.now()}${ext}`);
    }
});

export const upload = multer({ storage, limits: { fileSize: 200 * 1024 * 1024 } });

// ── Supabase client (service role — full access) ──────────
function getSupabase() {
    const url = process.env.SUPABASE_URL;
    const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!url || !key) throw new Error('SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY not set');
    return createClient(url, key, { auth: { persistSession: false } });
}

const BASE_URL = process.env.BASE_URL || 'http://localhost:5001';

// ══════════════════════════════════════════════════════════
//  FEED
// ══════════════════════════════════════════════════════════
export const getFeed = async (req: Request, res: Response) => {
    try {
        const { data, error } = await getSupabase()
            .from('videos')
            .select('*')
            .order('created_at', { ascending: false })
            .limit(50);
        if (error) throw error;
        // Normalize field names for frontend
        const videos = (data || []).map(normalizeVideo);
        res.json(videos);
    } catch (e: any) {
        console.error('getFeed error:', e.message);
        res.status(500).json({ message: 'Error fetching feed' });
    }
};

// ══════════════════════════════════════════════════════════
//  UPLOAD
// ══════════════════════════════════════════════════════════
export const uploadVideo = async (req: Request, res: Response) => {
    console.log('[UPLOAD-API] Incoming request...');
    try {
        const { description, userId, username, userPhoto, videoUrl: bodyVideoUrl, soundName, soundId } = req.body;
        const file = req.file;

        let videoUrl = bodyVideoUrl;
        if (file) videoUrl = `${BASE_URL}/uploads/${file.filename}`;

        if (!videoUrl) {
            return res.status(400).json({ success: false, message: 'No video file or URL provided.' });
        }

        const newVideo = {
            url: videoUrl,
            creator: username || '@user',
            user_id: userId || 'anonymous',
            user_photo: userPhoto || `https://i.pravatar.cc/150?u=${userId}`,
            description: description || '',
            likes: 0,
            comments: 0,
            shares: 0,
            music: soundName || 'Original Sound',
            sound_id: soundId || null,
            views: 0
        };

        const { data, error } = await getSupabase().from('videos').insert(newVideo).select().single();
        if (error) throw error;

        console.log('[UPLOAD-API] SUCCESS! ID:', data.id);
        res.json({ success: true, message: 'Upload successful', video: normalizeVideo(data) });
    } catch (e: any) {
        console.error('[UPLOAD-API] ERROR:', e.message);
        res.status(500).json({ success: false, message: 'Upload failed', details: e.message });
    }
};

// ══════════════════════════════════════════════════════════
//  LIKES
// ══════════════════════════════════════════════════════════
export const likeVideo = async (req: Request, res: Response) => {
    try {
        const { id } = req.params;
        const { userId } = req.body;
        if (!userId) return res.status(400).json({ message: 'User ID required' });

        const sb = getSupabase();

        // Check already liked
        const { data: existing } = await sb.from('video_likes')
            .select('id').eq('video_id', id).eq('user_id', userId).maybeSingle();

        if (existing) return res.status(400).json({ message: 'Already liked' });

        // Insert like
        await sb.from('video_likes').insert({ video_id: id, user_id: userId });

        // Increment
        const { data: video } = await sb.from('videos').select('likes').eq('id', id).single();
        const newLikes = (video?.likes || 0) + 1;
        await sb.from('videos').update({ likes: newLikes }).eq('id', id);

        res.json({ success: true, likes: newLikes });
    } catch (e: any) {
        console.error('[LIKE-API] Error:', e.message);
        res.status(500).json({ message: 'Error liking' });
    }
};

export const getLikedVideos = async (req: Request, res: Response) => {
    try {
        const { userId } = req.query;
        if (!userId) return res.status(400).json({ message: 'userId required' });

        const { data, error } = await getSupabase()
            .from('video_likes')
            .select('video_id, videos(*)')
            .eq('user_id', userId as string)
            .order('created_at', { ascending: false });

        if (error) throw error;
        const videos = (data || []).map((r: any) => normalizeVideo(r.videos)).filter(Boolean);
        res.json(videos);
    } catch (e: any) {
        console.error('[LIKED-VIDEOS] Error:', e.message);
        res.status(500).json({ message: 'Error fetching liked videos' });
    }
};

// ══════════════════════════════════════════════════════════
//  VIEWS
// ══════════════════════════════════════════════════════════
export const trackView = async (req: Request, res: Response) => {
    try {
        const { id } = req.params;
        const { data: video } = await getSupabase().from('videos').select('views').eq('id', id).single();
        const newViews = (video?.views || 0) + 1;
        await getSupabase().from('videos').update({ views: newViews }).eq('id', id);
        res.json({ success: true, views: newViews });
    } catch (e: any) {
        res.status(500).json({ message: 'Error tracking view' });
    }
};

// ══════════════════════════════════════════════════════════
//  FOLLOW
// ══════════════════════════════════════════════════════════
export const followUser = async (req: Request, res: Response) => {
    try {
        const { followerId, followedId } = req.body;
        if (!followerId || !followedId) return res.status(400).json({ message: 'Both IDs required' });

        const sb = getSupabase();
        const { data: existing } = await sb.from('follows')
            .select('id').eq('follower_id', followerId).eq('followed_id', followedId).maybeSingle();

        if (existing) {
            // Unfollow
            await sb.from('follows').delete().eq('follower_id', followerId).eq('followed_id', followedId);
            res.json({ success: true, following: false });
        } else {
            await sb.from('follows').insert({ follower_id: followerId, followed_id: followedId });
            res.json({ success: true, following: true });
        }
    } catch (e: any) {
        console.error('[FOLLOW-API] Error:', e.message);
        res.status(500).json({ message: 'Error following' });
    }
};

export const getFollowingContent = async (req: Request, res: Response) => {
    try {
        const { userId } = req.query;
        if (!userId) return res.json([]);

        const sb = getSupabase();
        const { data: follows } = await sb.from('follows')
            .select('followed_id').eq('follower_id', userId as string);

        if (!follows?.length) return res.json([]);

        const followedIds = follows.map((f: any) => f.followed_id);
        const { data, error } = await sb.from('videos')
            .select('*')
            .in('user_id', followedIds)
            .order('created_at', { ascending: false });

        if (error) throw error;
        res.json((data || []).map(normalizeVideo));
    } catch (e: any) {
        res.status(500).json({ message: 'Error fetching following feed' });
    }
};

// ══════════════════════════════════════════════════════════
//  COMMENTS
// ══════════════════════════════════════════════════════════
export const addComment = async (req: Request, res: Response) => {
    try {
        const { id } = req.params;
        const { text, userId, userName, userPhoto } = req.body;
        if (!text) return res.status(400).json({ message: 'Comment text required' });

        const sb = getSupabase();
        const { data, error } = await sb.from('comments').insert({
            video_id: id, text, user_id: userId,
            user_name: userName || 'User',
            user_photo: userPhoto || `https://i.pravatar.cc/150?u=${userId}`,
            likes: 0, reply_count: 0
        }).select().single();

        if (error) throw error;

        // Increment comment count
        const { data: video } = await sb.from('videos').select('comments').eq('id', id).single();
        await sb.from('videos').update({ comments: (video?.comments || 0) + 1 }).eq('id', id);

        res.json({ success: true, comment: data });
    } catch (e: any) {
        console.error('[COMMENT-API] Error:', e.message);
        res.status(500).json({ message: 'Error adding comment' });
    }
};

export const getComments = async (req: Request, res: Response) => {
    try {
        const { id } = req.params;
        const { userId } = req.query;

        const sb = getSupabase();
        const { data, error } = await sb.from('comments')
            .select('*').eq('video_id', id).order('created_at', { ascending: false });
        if (error) throw error;

        // Check liked state
        let likedIds: string[] = [];
        if (userId) {
            const { data: likes } = await sb.from('comment_likes')
                .select('comment_id').eq('user_id', userId as string);
            likedIds = (likes || []).map((l: any) => l.comment_id);
        }

        const comments = (data || []).map((c: any) => ({
            id: c.id, text: c.text, userId: c.user_id,
            userName: c.user_name, userPhoto: c.user_photo,
            createdAt: c.created_at, likes: c.likes,
            replyCount: c.reply_count, isLiked: likedIds.includes(c.id)
        }));

        res.json(comments);
    } catch (e: any) {
        res.status(500).json({ message: 'Error fetching comments' });
    }
};

export const likeComment = async (req: Request, res: Response) => {
    try {
        const { videoId, commentId } = req.params;
        const { userId } = req.body;
        if (!userId) return res.status(400).json({ message: 'UserId required' });

        const sb = getSupabase();
        const { data: existing } = await sb.from('comment_likes')
            .select('id').eq('comment_id', commentId).eq('user_id', userId).maybeSingle();

        const { data: comment } = await sb.from('comments').select('likes').eq('id', commentId).single();
        let newLikes = comment?.likes || 0;

        if (existing) {
            await sb.from('comment_likes').delete().eq('comment_id', commentId).eq('user_id', userId);
            newLikes = Math.max(0, newLikes - 1);
        } else {
            await sb.from('comment_likes').insert({ comment_id: commentId, user_id: userId });
            newLikes++;
        }

        await sb.from('comments').update({ likes: newLikes }).eq('id', commentId);
        res.json({ success: true, isLiked: !existing, likes: newLikes });
    } catch (e: any) {
        res.status(500).json({ message: 'Error liking comment' });
    }
};

export const addReply = async (req: Request, res: Response) => {
    try {
        const { videoId, commentId } = req.params;
        const { text, userId, userName, userPhoto } = req.body;
        if (!text) return res.status(400).json({ message: 'Reply text required' });

        const sb = getSupabase();
        const { data, error } = await sb.from('replies').insert({
            comment_id: commentId, video_id: videoId, text,
            user_id: userId, user_name: userName || 'User',
            user_photo: userPhoto || `https://i.pravatar.cc/150?u=${userId}`
        }).select().single();
        if (error) throw error;

        const { data: comment } = await sb.from('comments').select('reply_count').eq('id', commentId).single();
        await sb.from('comments').update({ reply_count: (comment?.reply_count || 0) + 1 }).eq('id', commentId);

        res.json({ success: true, reply: data });
    } catch (e: any) {
        res.status(500).json({ message: 'Error adding reply' });
    }
};

export const getReplies = async (req: Request, res: Response) => {
    try {
        const { commentId } = req.params;
        const { data, error } = await getSupabase().from('replies')
            .select('*').eq('comment_id', commentId).order('created_at', { ascending: true });
        if (error) throw error;
        res.json(data || []);
    } catch (e: any) {
        res.status(500).json({ message: 'Error fetching replies' });
    }
};

// ══════════════════════════════════════════════════════════
//  PROFILE
// ══════════════════════════════════════════════════════════
export const getProfile = async (req: Request, res: Response) => {
    try {
        const { userId, currentUserId } = req.query;
        if (!userId) return res.status(400).json({ message: 'userId required' });

        const sb = getSupabase();

        // User videos
        const { data: videos } = await sb.from('videos')
            .select('*').eq('user_id', userId as string).order('created_at', { ascending: false });

        const userVideos = (videos || []).map(normalizeVideo);
        const totalLikes = userVideos.reduce((acc, v) => acc + (v.likes || 0), 0);

        // Follower/following counts
        const { count: followersCount } = await sb.from('follows')
            .select('*', { count: 'exact', head: true }).eq('followed_id', userId as string);
        const { count: followingCount } = await sb.from('follows')
            .select('*', { count: 'exact', head: true }).eq('follower_id', userId as string);

        // Is following
        let isFollowing = false;
        if (currentUserId) {
            const { data: f } = await sb.from('follows')
                .select('id').eq('follower_id', currentUserId as string).eq('followed_id', userId as string).maybeSingle();
            isFollowing = !!f;
        }

        // User metadata from users table (if exists)
        const { data: userMeta } = await sb.from('users').select('*').eq('uid', userId as string).maybeSingle();

        res.json({
            userId,
            username: userMeta?.username || `@${(userId as string).slice(0, 8)}`,
            displayName: userMeta?.display_name || userMeta?.displayName || 'User',
            photoURL: userMeta?.photo_url || userMeta?.photoURL || (userVideos[0] as any)?.userPhoto || `https://i.pravatar.cc/150?u=${userId}`,
            bio: userMeta?.bio || '',
            website: userMeta?.website || '',
            following: followingCount || 0,
            followers: followersCount || 0,
            likes: totalLikes,
            isFollowing,
            posts: userVideos
        });
    } catch (e: any) {
        console.error('getProfile error:', e.message);
        res.status(500).json({ message: 'Error fetching profile' });
    }
};

// ══════════════════════════════════════════════════════════
//  SEARCH
// ══════════════════════════════════════════════════════════
export const searchUsers = async (req: Request, res: Response) => {
    try {
        const { q } = req.query;
        if (!q) return res.json([]);

        const { data, error } = await getSupabase().from('users')
            .select('*').or(`username.ilike.%${q}%,display_name.ilike.%${q}%`).limit(10);
        if (error) throw error;
        res.json((data || []).map((u: any) => ({
            uid: u.uid, text: u.username || `@${u.uid?.slice(0, 8)}`,
            subtext: u.display_name || 'User',
            avatar: u.photo_url || `https://i.pravatar.cc/150?u=${u.uid}`,
            type: 'user'
        })));
    } catch (e: any) {
        res.status(500).json({ message: 'Search failed' });
    }
};

export const searchVideos = async (req: Request, res: Response) => {
    try {
        const { q } = req.query;
        if (!q) return res.json([]);

        const { data, error } = await getSupabase().from('videos')
            .select('*').ilike('description', `%${q}%`).limit(20);
        if (error) throw error;
        res.json((data || []).map(normalizeVideo));
    } catch (e: any) {
        res.status(500).json({ message: 'Video search failed' });
    }
};

export const deleteVideo = async (req: Request, res: Response) => {
    try {
        const { id } = req.params;
        const { userId } = req.body;
        if (!userId) return res.status(401).json({ message: 'Unauthorized' });

        const sb = getSupabase();
        const { data: video } = await sb.from('videos').select('user_id').eq('id', id).single();
        if (!video) return res.status(404).json({ message: 'Video not found' });
        if (video.user_id !== userId) return res.status(403).json({ message: 'Forbidden' });

        await sb.from('videos').delete().eq('id', id);
        res.json({ success: true, message: 'Video deleted' });
    } catch (e: any) {
        res.status(500).json({ message: 'Error deleting video' });
    }
};

export const getVideosBySound = async (req: Request, res: Response) => {
    try {
        const { id } = req.params;
        const { data, error } = await getSupabase().from('videos')
            .select('*').eq('sound_id', id).order('created_at', { ascending: false });
        if (error) throw error;
        res.json((data || []).map(normalizeVideo));
    } catch (e: any) {
        res.status(500).json({ message: 'Error fetching sound videos' });
    }
};

export const getInbox = async (req: Request, res: Response) => {
    res.json({ activities: [] });
};

// ══════════════════════════════════════════════════════════
//  HELPER — normalize DB row → frontend shape
// ══════════════════════════════════════════════════════════
function normalizeVideo(v: any) {
    if (!v) return v;
    return {
        id: v.id,
        url: v.url,
        creator: v.creator || '@user',
        userId: v.user_id || v.userId,
        userPhoto: v.user_photo || v.userPhoto,
        description: v.description || '',
        likes: v.likes || 0,
        comments: v.comments || 0,
        shares: v.shares || 0,
        music: v.music || 'Original Sound',
        soundId: v.sound_id || v.soundId,
        views: v.views || 0,
        createdAt: v.created_at || v.createdAt
    };
}
