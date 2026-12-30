// Exact documents shared by the calling code and the independent publisher.
export const feedbackQuery = `query($owner:String!,$name:String!,$pr:Int!){
  repository(owner:$owner,name:$name){databaseId nameWithOwner pullRequest(number:$pr){
    number headRefOid
    reviews(first:100){totalCount nodes{databaseId state submittedAt lastEditedAt
      author{__typename login ... on User{databaseId}} commit{oid}
      comments(first:100){totalCount nodes{databaseId}}}}
    reviewThreads(first:100){totalCount nodes{id isResolved
      resolvedBy{__typename login ... on User{databaseId}}
      comments(first:100){totalCount nodes{databaseId}}}}
  }}
}`;
export const commitQuery =
  "mutation($input:CreateCommitOnBranchInput!){createCommitOnBranch(input:$input){commit{oid tree{oid}}}}";
export const refsQuery =
  "mutation($input:UpdateRefsInput!){updateRefs(input:$input){clientMutationId}}";
export const resolveQuery =
  "mutation($id:ID!){resolveReviewThread(input:{threadId:$id}){thread{isResolved}}}";
export const threadsQuery =
  "query($id:ID!){node(id:$id){... on PullRequest{reviewThreads(first:100){pageInfo{hasNextPage} nodes{id isResolved comments(first:1){totalCount nodes{databaseId}}}}}}}";
export const readyQuery =
  "mutation($id:ID!){" +
  "markPullRequestReadyForReview" +
  "(input:{pullRequestId:$id}){pullRequest{isDraft headRefOid}}}";
