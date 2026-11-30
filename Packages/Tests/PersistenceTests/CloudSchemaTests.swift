#if DEBUG
  import CoreData
  import SwiftData
  import Testing

  @testable import Persistence

  @Suite struct CloudSchemaTests {
    /// The initializer uploads this model, so it has to carry everything the app's store holds.
    @Test func theUploadedModelCoversEveryEntityAndPropertyOfTheStore() throws {
      let model = try #require(PersistenceContainer.managedObjectModel())
      let uploaded = Dictionary(
        uniqueKeysWithValues: model.entities.map { ($0.name ?? "", Set($0.propertiesByName.keys)) })
      let stored = Dictionary(
        uniqueKeysWithValues: PersistenceContainer.schema.entities.map {
          ($0.name, Set($0.storedProperties.map(\.name)))
        })
      #expect(uploaded == stored)
      #expect(uploaded.count == 5)
      let session = try #require(uploaded["StoredSession"])
      #expect(session.isSuperset(of: ["summary", "state", "audioPath"]))
      let thread = try #require(uploaded["StoredThread"])
      #expect(thread.isSuperset(of: ["resolvedAt", "resolvedIn"]))
    }

    /// CloudKit refuses a model with a required attribute that has no default or a relationship
    /// without an inverse.
    @Test func everyPropertyMeetsTheCloudKitRules() throws {
      let model = try #require(PersistenceContainer.managedObjectModel())
      for entity in model.entities {
        for attribute in entity.attributesByName.values {
          #expect(
            attribute.isOptional || attribute.defaultValue != nil,
            "\(entity.name ?? "").\(attribute.name)")
        }
        for relationship in entity.relationshipsByName.values {
          let name: Comment = "\(entity.name ?? "").\(relationship.name)"
          #expect(relationship.isOptional, name)
          #expect(relationship.inverseRelationship != nil, name)
        }
      }
    }
  }
#endif
