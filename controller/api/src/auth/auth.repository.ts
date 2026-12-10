import { MongoClient } from 'mongodb';
import type { SessionDocument, UserDocument } from './auth.types.js';

/**
 * Owns the controller-side authentication collections. Sessions are keyed by
 * the token digest and expire through a MongoDB TTL index.
 */
export class AuthRepository {
  private readonly client = new MongoClient(
    process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017/samplebot',
    { serverSelectionTimeoutMS: 5000 },
  );

  database() {
    return this.client.db();
  }

  users() {
    return this.database().collection<UserDocument>('users');
  }

  sessions() {
    return this.database().collection<SessionDocument>('auth_sessions');
  }

  async ensureIndexes(): Promise<void> {
    await this.sessions().createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
  }

  async close(): Promise<void> {
    await this.client.close();
  }
}
