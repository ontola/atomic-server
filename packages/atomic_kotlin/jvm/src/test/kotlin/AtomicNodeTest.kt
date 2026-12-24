import kotlinx.coroutines.runBlocking
import uniffi.atomic_kotlin.AtomicNode
import uniffi.atomic_kotlin.AtomicValue
import uniffi.atomic_kotlin.PropertyValue
import uniffi.atomic_kotlin.QueryParams
import kotlin.io.path.createTempDirectory
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

private const val IS_A = "https://atomicdata.dev/properties/isA"
private const val PARENT = "https://atomicdata.dev/properties/parent"
private const val NAME = "https://atomicdata.dev/properties/name"
private const val FOLDER = "https://atomicdata.dev/classes/Folder"

class AtomicNodeTest {
    @Test
    fun createAndQuery() = runBlocking {
        val node = AtomicNode.open(createTempDirectory("atomic").toString())
        val agent = node.createAgent("Alice")
        assertTrue(agent.secret.isNotEmpty())
        val drive = node.createDrive("Notes")
        node.setActiveDrive(drive)

        val subject = node.create(listOf(
            PropertyValue(IS_A, AtomicValue.ResourceArray(listOf(FOLDER))),
            PropertyValue(PARENT, AtomicValue.AtomicUrl(drive)),
            PropertyValue(NAME, AtomicValue.String("Hello")),
        ))
        val found = node.query(QueryParams(property = PARENT, value = AtomicValue.AtomicUrl(drive)))
        val mine = found.single { it.subject == subject }
        assertEquals(AtomicValue.String("Hello"), mine.props.single { it.property == NAME }.value)

        node.update(subject, listOf(PropertyValue(NAME, AtomicValue.String("Bye"))), emptyList())
        assertEquals(AtomicValue.String("Bye"), node.get(subject).props.single { it.property == NAME }.value)
    }
}
