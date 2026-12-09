import { failAction } from '../../../../src/common/helpers/fail-action.js'

describe('failing a Hapi action', () => {
  test('throws the error it is given', () => {
    const mockRequest = {}
    const mockToolkit = {}
    const mockError = Error('Something terrible has happened!')

    expect(() => failAction(mockRequest, mockToolkit, mockError)).toThrow(
      'Something terrible has happened!'
    )
  })
})
