import type { Data } from '#client/data'

// Response interfaces
export interface ExtensionSignInResponse {
  success: boolean
  message: string
  data: {
    token: string
    user: Data.User
  }
}

export interface ExtensionStatusResponse {
  success: boolean
  message: string
  data: {
    total: number
    processed: number
    failed: number
    isComplete: boolean
  }
}
