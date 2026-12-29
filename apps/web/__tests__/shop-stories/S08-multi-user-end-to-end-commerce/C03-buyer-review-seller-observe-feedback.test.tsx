/** @vitest-environment jsdom */
import { beforeEach, expect, it } from 'vitest'
import { writeReview, orderReviews, productReviews } from '../../../src/lib/shop-api'
import { fetchApiMock, resetMocks } from '../_shared/test-helpers'
beforeEach(resetMocks)

it('posts the reviewed product, keeps the order in the path and reads both review views', async () => {
  const input = { productId: 'p1', rating: 5, isAnonymous: true }
  const review = { ...input, id: 'r1' }
  fetchApiMock
    .mockResolvedValueOnce(review)
    .mockResolvedValueOnce([review])
    .mockResolvedValueOnce({ items: [review], nextOffset: null })
  await writeReview('o1', input)
  expect(await orderReviews('o1')).toEqual([review])
  expect(await productReviews('p1')).toEqual([review])
  const [[url, request], [buyer], [catalog]] = fetchApiMock.mock.calls
  expect([url, request.method, buyer, catalog]).toEqual([
    '/api/orders/o1/reviews',
    'POST',
    '/api/orders/o1/reviews',
    '/api/products/p1/reviews?limit=100&offset=0',
  ])
  expect(JSON.parse(request.body)).toEqual(input)
})
