import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { VoyageEmbeddings } from '@langchain/community/embeddings/voyage';
import { PGVectorStore } from '@langchain/community/vectorstores/pgvector';
import { DatabaseService } from '../database/database.service';

@Injectable()
export class EmbeddingService implements OnModuleInit {
  private readonly logger = new Logger(EmbeddingService.name);
  private vectorStore: PGVectorStore;
  private readonly voyageEmbeddings?: VoyageEmbeddings;
  private readonly voyageEnabled: boolean;

  constructor(
    private readonly config: ConfigService,
    private readonly db: DatabaseService,
  ) {
    this.voyageEnabled = this.config.get<string>('VOYAGE_ENABLED') === 'true';
    if (this.voyageEnabled) {
      this.voyageEmbeddings = new VoyageEmbeddings({
        apiKey: this.config.get<string>('VOYAGE_API_KEY'),
        modelName: 'voyage-3',
      });
    }
  }

  async onModuleInit() {
    if (!this.voyageEnabled) {
      this.logger.log('EmbeddingService: Voyage AI disabled (VOYAGE_ENABLED != true), skipping init');
      return;
    }
    // PGVectorStore creates and manages the song_embeddings table automatically
    this.vectorStore = await PGVectorStore.initialize(this.voyageEmbeddings!, {
      pool: this.db.pool,
      tableName: 'song_embeddings',
      columns: {
        idColumnName: 'id',
        vectorColumnName: 'embedding',
        contentColumnName: 'content',
        metadataColumnName: 'metadata',
      },
    });
    await this.db.ensureHnswIndex('song_embeddings', 'idx_song_embeddings_hnsw');
    this.logger.log('PGVectorStore initialized');
  }

  async embedSong(
    songId: string,
    userId: string,
    title: string,
    artist?: string | null,
    key?: string | null,
  ): Promise<void> {
    if (!this.voyageEnabled) return;
    try {
      const content = [title, artist, key].filter(Boolean).join(' ');
      await this.vectorStore.delete({ ids: [songId] });
      await this.vectorStore.addDocuments(
        [{ pageContent: content, metadata: { songId, userId } }],
        { ids: [songId] },
      );
      this.logger.debug(`Embedded song "${title}" (id=${songId})`);
    } catch (err) {
      this.logger.error(`Failed to embed song id=${songId}: ${err}`);
    }
  }

  /**
   * Search songs by semantic similarity to a natural language query.
   * Filters by userId so users only see their own songs.
   */
  async searchSimilar(userId: string, query: string, limit = 5): Promise<string[]> {
    if (!this.voyageEnabled) return [];
    const results = await this.vectorStore.similaritySearch(query, limit, { userId });
    return results.map(r => r.metadata.songId as string);
  }
}
