import { inject } from '@adonisjs/core'
import type { ModelQueryBuilderContract } from '@adonisjs/lucid/types/model'
import Bookmark from '#models/bookmark'
import { type SearchQueryParams } from '#validators/search'
import { FolderService } from './folder_service.ts'

@inject()
export class SearchService {
  constructor(protected folderService: FolderService) {}

  private _applySearchConstraints(
    builder: ModelQueryBuilderContract<typeof Bookmark>,
    searchTerm: string
  ) {
    builder.where((searchBuilder) => {
      searchBuilder
        .whereILike('title', `%${searchTerm}%`)
        .orWhereILike('url', `%${searchTerm}%`)
        .orWhereRaw('tags::text ILIKE ?', [`%${searchTerm}%`])
    })
  }

  private _preloadBookmarkRelations(
    builder: ModelQueryBuilderContract<typeof Bookmark>,
    userId: string
  ) {
    builder
      .preload('folder', (folderQuery) => {
        folderQuery.select('id', 'name', 'is_system')
        folderQuery.preload('members', (memberQuery) => {
          memberQuery.where('user_id', userId).select('folder_id', 'access_level')
        })
      })
      .preload('user', (userQuery) => userQuery.select('first_name', 'last_name', 'avatar_url'))
  }

  private async _paginateBookmarks(
    builder: ModelQueryBuilderContract<typeof Bookmark>,
    page: number,
    limit: number
  ) {
    const paginator = await builder.paginate(page, limit)
    const meta = paginator.getMeta()

    return {
      bookmarks: paginator.all(),
      meta: {
        currentPage: meta.currentPage,
        totalPages: meta.lastPage,
        totalCount: meta.total,
      },
    }
  }

  async searchBookmarks(userId: string, data: SearchQueryParams) {
    const { query, page = 1, limit = 20 } = data

    const allowedFolderIds = await this.folderService.getAccessibleFolderIds(userId)

    if (allowedFolderIds.length === 0) {
      return this._paginateBookmarks(Bookmark.query().whereNull('id'), page, limit)
    }

    const bookmarksQuery = Bookmark.query().whereIn('folder_id', allowedFolderIds)

    this._applySearchConstraints(bookmarksQuery, query)

    this._preloadBookmarkRelations(bookmarksQuery, userId)

    return this._paginateBookmarks(bookmarksQuery, page, limit)
  }

  async searchBookmarksInFolder(folderId: string, data: SearchQueryParams, userId: string) {
    const { query, page = 1, limit = 20 } = data

    const bookmarksQuery = Bookmark.query().where('folder_id', folderId)

    this._applySearchConstraints(bookmarksQuery, query)

    this._preloadBookmarkRelations(bookmarksQuery, userId)

    return this._paginateBookmarks(bookmarksQuery, page, limit)
  }
}
